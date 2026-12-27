const express = require('express');
const mysql = require('mysql2/promise');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// === НАСТРОЙКИ РАЗРАБОТЧИКА ===
const M_PAUSE_MINUTES = 15; // Техническая пауза между сеансами (в минутах)
const N_MAX_TICKETS = 5;    // Максимум билетов в одни руки на один сеанс

// === ПОДКЛЮЧЕНИЕ К MYSQL ===
const pool = mysql.createPool({
    host: 'localhost',
    user: 'root',
    password: '2281488',
    database: 'cinema',
    waitForConnections: true,
    connectionLimit: 10
});

const generateId = () => String(Date.now());

async function checkSessionOverlap(conn, hallId, startDateTime, durationMinutes, excludeSessionId = null) {
    const newStart = new Date(startDateTime).getTime();
    const newEnd = newStart + (durationMinutes + M_PAUSE_MINUTES) * 60000;

    let query = 'SELECT id, film_name, session_datetime, duration_minutes FROM sessions WHERE hall_id = ?';
    const params = [hallId];

    if (excludeSessionId) {
        query += ' AND id != ?';
        params.push(excludeSessionId);
    }

    const [existingSessions] = await conn.query(query, params);

    for (const s of existingSessions) {
        const exStart = new Date(s.session_datetime).getTime();
        const exEnd = exStart + (s.duration_minutes + M_PAUSE_MINUTES) * 60000;

        if (newStart < exEnd && newEnd > exStart) {
            return 'Пересечение с сеансом «' + s.film_name + '» (с учётом паузы ' + M_PAUSE_MINUTES + ' мин.)';
        }
    }
    return null;
}

// 1. Получить константы M и N и список залов
app.get('/api/init', async (req, res) => {
    try {
        const [halls] = await pool.query('SELECT * FROM halls');
        res.json({ halls, M: M_PAUSE_MINUTES, N: N_MAX_TICKETS });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 2. Получить все сеансы вместе с залами и списком броней
app.get('/api/sessions', async (req, res) => {
    try {
        const [sessions] = await pool.query(
            'SELECT s.*, h.name AS hall_name, h.capacity AS hall_capacity ' +
            'FROM sessions s JOIN halls h ON s.hall_id = h.id ' +
            'ORDER BY s.session_datetime ASC'
        );
        const [bookings] = await pool.query('SELECT * FROM bookings');

        const result = sessions.map(s => {
            const sessionBookings = bookings.filter(b => b.session_id === s.id);
            const bookedCount = sessionBookings.reduce((sum, b) => sum + b.tickets_count, 0);
            return {
                ...s,
                booked_count: bookedCount,
                free_seats: s.hall_capacity - bookedCount,
                bookings: sessionBookings
            };
        });

        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 3. Добавить новый сеанс
app.post('/api/sessions', async (req, res) => {
    const { film_name, session_datetime, duration_minutes, hall_id } = req.body;
    if (!film_name || !session_datetime || !duration_minutes || !hall_id) {
        return res.status(400).json({ error: 'Заполните все поля сеанса' });
    }

    const conn = await pool.getConnection();
    try {
        const overlapError = await checkSessionOverlap(conn, hall_id, session_datetime, Number(duration_minutes));
        if (overlapError) {
            return res.status(400).json({ error: overlapError });
        }

        const id = generateId();
        await conn.query(
            'INSERT INTO sessions (id, film_name, session_datetime, duration_minutes, hall_id) VALUES (?, ?, ?, ?, ?)',
            [id, film_name.trim(), session_datetime, Number(duration_minutes), hall_id]
        );
        res.status(201).json({ id, message: 'Сеанс добавлен' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    } finally {
        conn.release();
    }
});

// 4. Редактировать сеанс
app.put('/api/sessions/:id', async (req, res) => {
    const { id } = req.params;
    const { film_name, session_datetime, duration_minutes, hall_id } = req.body;

    const conn = await pool.getConnection();
    try {
        const [[hall]] = await conn.query('SELECT capacity FROM halls WHERE id = ?', [hall_id]);
        const [[booked]] = await conn.query('SELECT COALESCE(SUM(tickets_count), 0) AS total FROM bookings WHERE session_id = ?', [id]);
        if (booked.total > hall.capacity) {
            return res.status(400).json({
                error: 'В выбранном зале мест (' + hall.capacity + ') меньше, чем уже забронировано билетов (' + booked.total + ')'
            });
        }

        const overlapError = await checkSessionOverlap(conn, hall_id, session_datetime, Number(duration_minutes), id);
        if (overlapError) {
            return res.status(400).json({ error: overlapError });
        }

        await conn.query(
            'UPDATE sessions SET film_name = ?, session_datetime = ?, duration_minutes = ?, hall_id = ? WHERE id = ?',
            [film_name.trim(), session_datetime, Number(duration_minutes), hall_id, id]
        );
        res.json({ message: 'Сеанс обновлён' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    } finally {
        conn.release();
    }
});

// 5. Удалить сеанс
app.delete('/api/sessions/:id', async (req, res) => {
    try {
        await pool.query('DELETE FROM sessions WHERE id = ?', [req.params.id]);
        res.json({ message: 'Сеанс удалён' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});
// 6. Добавить бронь
app.post('/api/sessions/:sessionId/bookings', async (req, res) => {
    const { sessionId } = req.params;
    const customerName = (req.body.customer_name || '').trim();
    const count = Number(req.body.tickets_count);

    if (!customerName || !Number.isInteger(count) || count <= 0) {
        return res.status(400).json({ error: 'Укажите корректное ФИО и положительное целое число билетов' });
    }

    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();

        const [[session]] = await conn.query(
            'SELECT s.id, h.capacity FROM sessions s JOIN halls h ON s.hall_id = h.id WHERE s.id = ?',
            [sessionId]
        );
        if (!session) throw new Error('Сеанс не найден');

        const [[bookedRow]] = await conn.query(
            'SELECT COALESCE(SUM(tickets_count), 0) AS total FROM bookings WHERE session_id = ?',
            [sessionId]
        );
        const freeSeats = session.capacity - bookedRow.total;

        if (count > freeSeats) {
            await conn.rollback();
            return res.status(400).json({ error: 'Недостаточно свободных мест в зале. Доступно: ' + freeSeats });
        }

        const [existing] = await conn.query(
            'SELECT * FROM bookings WHERE session_id = ? AND LOWER(customer_name) = LOWER(?)',
            [sessionId, customerName]
        );

        if (existing.length > 0) {
            const currentBooking = existing[0];
            const newTotalForPerson = currentBooking.tickets_count + count;
            if (newTotalForPerson > N_MAX_TICKETS) {
                await conn.rollback();
                return res.status(400).json({
                    error: 'Превышен лимит (' + N_MAX_TICKETS + ' билетов в одни руки). У клиента уже забронировано: ' + currentBooking.tickets_count
                });
            }
            await conn.query('UPDATE bookings SET tickets_count = ? WHERE id = ?', [newTotalForPerson, currentBooking.id]);
        } else {
            if (count > N_MAX_TICKETS) {
                await conn.rollback();
                return res.status(400).json({ error: 'В одни руки выдаётся не более ' + N_MAX_TICKETS + ' билетов' });
            }
            const id = generateId();
            await conn.query(
                'INSERT INTO bookings (id, session_id, customer_name, tickets_count) VALUES (?, ?, ?, ?)',
                [id, sessionId, customerName, count]
            );
        }

        await conn.commit();
        res.status(201).json({ message: 'Бронь успешно оформлена' });
    } catch (err) {
        await conn.rollback();
        res.status(500).json({ error: err.message });
    } finally {
        conn.release();
    }
});

// 7. Редактировать существующую бронь
app.put('/api/bookings/:id', async (req, res) => {
    const { id } = req.params;
    const customerName = (req.body.customer_name || '').trim();
    const newCount = Number(req.body.tickets_count);

    if (!customerName || !Number.isInteger(newCount) || newCount <= 0) {
        return res.status(400).json({ error: 'Укажите корректное ФИО и положительное целое число билетов' });
    }
    if (newCount > N_MAX_TICKETS) {
        return res.status(400).json({ error: 'В одни руки выдаётся не более ' + N_MAX_TICKETS + ' билетов' });
    }

    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();

        const [[booking]] = await conn.query('SELECT * FROM bookings WHERE id = ?', [id]);
        if (!booking) {
            await conn.rollback();
            return res.status(404).json({ error: 'Бронь не найдена' });
        }

        const [[session]] = await conn.query(
            'SELECT h.capacity FROM sessions s JOIN halls h ON s.hall_id = h.id WHERE s.id = ?',
            [booking.session_id]
        );

        const [[otherBooked]] = await conn.query(
            'SELECT COALESCE(SUM(tickets_count), 0) AS total FROM bookings WHERE session_id = ? AND id != ?',
            [booking.session_id, id]
        );

        if (otherBooked.total + newCount > session.capacity) {
            await conn.rollback();
            return res.status(400).json({
                error: 'Недостаточно свободных мест в зале. Максимум для этой брони: ' + (session.capacity - otherBooked.total)
            });
        }

        const [duplicate] = await conn.query(
            'SELECT * FROM bookings WHERE session_id = ? AND LOWER(customer_name) = LOWER(?) AND id != ?',
            [booking.session_id, customerName, id]
        );

        if (duplicate.length > 0) {
            const target = duplicate[0];
            const combined = target.tickets_count + newCount;
            if (combined > N_MAX_TICKETS) {
                await conn.rollback();
                return res.status(400).json({
                    error: 'На этого клиента уже есть бронь (' + target.tickets_count + ' бил.). Сумма (' + combined + ') превысит лимит N = ' + N_MAX_TICKETS
                });
            }
            await conn.query('UPDATE bookings SET tickets_count = ? WHERE id = ?', [combined, target.id]);
            await conn.query('DELETE FROM bookings WHERE id = ?', [id]);
        } else {
            await conn.query('UPDATE bookings SET customer_name = ?, tickets_count = ? WHERE id = ?', [customerName, newCount, id]);
        }

        await conn.commit();
        res.json({ message: 'Бронь обновлена' });
    } catch (err) {
        await conn.rollback();
        res.status(500).json({ error: err.message });
    } finally {
        conn.release();
    }
});

// 8. Удалить бронь
app.delete('/api/bookings/:id', async (req, res) => {
    try {
        await pool.query('DELETE FROM bookings WHERE id = ?', [req.params.id]);
        res.json({ message: 'Бронь удалена' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 9. Перебросить бронь на другой сеанс
app.post('/api/bookings/:id/transfer', async (req, res) => {
    const { id } = req.params;
    const { target_session_id } = req.body;

    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();

        const [[booking]] = await conn.query('SELECT * FROM bookings WHERE id = ?', [id]);
        if (!booking) {
            await conn.rollback();
            return res.status(404).json({ error: 'Бронь не найдена' });
        }
        if (booking.session_id === target_session_id) {
            await conn.rollback();
            return res.status(400).json({ error: 'Бронь уже привязана к этому сеансу' });
        }

        const [[sourceSession]] = await conn.query('SELECT film_name FROM sessions WHERE id = ?', [booking.session_id]);
        const [[targetSession]] = await conn.query(
            'SELECT s.id, s.film_name, h.capacity FROM sessions s JOIN halls h ON s.hall_id = h.id WHERE s.id = ?',
            [target_session_id]
        );

        if (!targetSession) {
            await conn.rollback();
            return res.status(404).json({ error: 'Целевой сеанс не найден' });
        }
        if (sourceSession.film_name.toLowerCase() !== targetSession.film_name.toLowerCase()) {
            await conn.rollback();
            return res.status(400).json({ error: 'Перенос возможен только на сеанс с тем же фильмом' });
        }

        const [[bookedRow]] = await conn.query(
            'SELECT COALESCE(SUM(tickets_count), 0) AS total FROM bookings WHERE session_id = ?',
            [target_session_id]
        );
        const freeSeats = targetSession.capacity - bookedRow.total;
        if (booking.tickets_count > freeSeats) {
            await conn.rollback();
            return res.status(400).json({ error: 'На целевом сеансе недостаточно мест (свободно: ' + freeSeats + ')' });
        }

        const [existingOnTarget] = await conn.query(
            'SELECT * FROM bookings WHERE session_id = ? AND LOWER(customer_name) = LOWER(?)',
            [target_session_id, booking.customer_name]
        );

        if (existingOnTarget.length > 0) {
            const targetBooking = existingOnTarget[0];
            const combinedCount = targetBooking.tickets_count + booking.tickets_count;
            if (combinedCount > N_MAX_TICKETS) {
                await conn.rollback();
                return res.status(400).json({
                    error: 'Невозможно перенести: суммарное число билетов клиента на целевом сеансе (' + combinedCount + ') превысит лимит N = ' + N_MAX_TICKETS
                });
            }
            await conn.query('UPDATE bookings SET tickets_count = ? WHERE id = ?', [combinedCount, targetBooking.id]);
            await conn.query('DELETE FROM bookings WHERE id = ?', [booking.id]);
        } else {
            await conn.query('UPDATE bookings SET session_id = ? WHERE id = ?', [target_session_id, booking.id]);
        }

        await conn.commit();
        res.json({ message: 'Бронь успешно перенесена' });
    } catch (err) {
        await conn.rollback();
        res.status(500).json({ error: err.message });
    } finally {
        conn.release();
    }
});

app.listen(3000, () => {
    console.log('Сервер запущен: http://localhost:3000');
});
