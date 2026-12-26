export type Message = {
    uaid: string;
    chid: string;
    version: string;
    expiresAt: number;
    // the notification, ready to be sent
    payload: string;
};

export type AddResult = 'ok' | 'full' | 'over-budget';

export type MailboxLimits = {
    perChannel: number;
    maxBytes: number;
    ackTimeoutMs: number;
};

// Messages waiting to be acknowledged by a browser.
//
// Upstream keeps them in memory. The hub loses its memory all the time, so
// they are on disk here. The free plan allows 100k rows written per day, and
// index entries count as rows: each message costs two for storing it and two
// for deleting it. That's why there's only the one index, and why everything
// else is looked up through the primary key.
export class Mailbox {
    #sql: SqlStorage;
    #limits: MailboxLimits;
    #seq = 0;

    constructor(sql: SqlStorage, limits: MailboxLimits) {
        this.#sql = sql;
        this.#limits = limits;

        // A message is in flight while `sent_to` is the id of the connection
        // which is open. Ids are never reused, so once the browser comes back
        // on a new one, everything that wasn't acked is due again.
        sql.exec(`
            CREATE TABLE IF NOT EXISTS messages (
                uaid TEXT NOT NULL,
                chid TEXT NOT NULL,
                version TEXT NOT NULL,
                seq INTEGER NOT NULL,
                expires_at INTEGER NOT NULL,
                sent_to TEXT,
                sent_at INTEGER NOT NULL DEFAULT 0,
                bytes INTEGER NOT NULL,
                payload TEXT NOT NULL,
                PRIMARY KEY (uaid, chid, version)
            ) WITHOUT ROWID;
            CREATE INDEX IF NOT EXISTS messages_expiry
                ON messages (expires_at);
        `);
    }

    #number(query: string, ...params: SqlStorageValue[]) {
        const row = this.#sql.exec<{ n: number | null }>(query, ...params);
        return row.one().n;
    }

    // `sentTo` is the connection it's going to be sent to right away, if any.
    add(message: Message, sentTo: string | null, now: number): AddResult {
        const { uaid, chid, version, expiresAt, payload } = message;
        const { maxBytes, perChannel } = this.#limits;

        // The file may be larger than what's in it, but never smaller, so
        // adding everything up is only needed when it's large.
        if (
            this.#sql.databaseSize > maxBytes &&
            this.#number('SELECT sum(bytes) AS n FROM messages')! +
                    payload.length > maxBytes
        ) {
            return 'over-budget';
        }

        const inChannel = this.#number(
            `SELECT count(*) AS n FROM messages
            WHERE uaid = ? AND chid = ? AND expires_at > ?`,
            uaid,
            chid,
            now,
        )!;
        if (inChannel >= perChannel) {
            return 'full';
        }

        // Increases even if several messages arrive within a millisecond.
        this.#seq = Math.max(now * 1000, this.#seq + 1);
        this.#sql.exec(
            `INSERT INTO messages (
                uaid, chid, version, seq, expires_at, sent_to, sent_at,
                bytes, payload
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            uaid,
            chid,
            version,
            this.#seq,
            expiresAt,
            sentTo,
            sentTo ? now : 0,
            payload.length,
            payload,
        );
        return 'ok';
    }

    // Messages which weren't sent to this connection yet, oldest first.
    // Without their payload, since there might be a lot of them.
    unsent(uaid: string, connection: string, now: number) {
        return this.#sql.exec<{ chid: string; version: string; bytes: number }>(
            `SELECT chid, version, bytes FROM messages
            WHERE uaid = ? AND sent_to IS NOT ? AND expires_at > ?
            ORDER BY seq`,
            uaid,
            connection,
            now,
        );
    }

    // Marks a message as sent and returns its payload.
    take(
        uaid: string,
        { chid, version }: { chid: string; version: string },
        connection: string,
        now: number,
    ) {
        return this.#sql.exec<{ payload: string }>(
            `UPDATE messages SET sent_to = ?, sent_at = ?
            WHERE uaid = ? AND chid = ? AND version = ?
            RETURNING payload`,
            connection,
            now,
            uaid,
            chid,
            version,
        ).one().payload;
    }

    inflightBytes(uaid: string, connection: string) {
        return this.#number(
            `SELECT sum(bytes) AS n FROM messages
            WHERE uaid = ? AND sent_to = ?`,
            uaid,
            connection,
        ) ?? 0;
    }

    // When the oldest message in flight has to be acked by, if there's any.
    ackBy(uaid: string, connection: string) {
        const oldest = this.#number(
            `SELECT min(sent_at) AS n FROM messages
            WHERE uaid = ? AND sent_to = ?`,
            uaid,
            connection,
        );
        return oldest === null ? Infinity : oldest + this.#limits.ackTimeoutMs;
    }

    ack(uaid: string, version: string, connection: string) {
        this.#sql.exec(
            `DELETE FROM messages
            WHERE uaid = ? AND version = ? AND sent_to = ?`,
            uaid,
            version,
            connection,
        );
    }

    remove(uaid: string, version: string) {
        this.#sql.exec(
            'DELETE FROM messages WHERE uaid = ? AND version = ?',
            uaid,
            version,
        );
    }

    removeChannel(uaid: string, chid: string) {
        this.#sql.exec(
            'DELETE FROM messages WHERE uaid = ? AND chid = ?',
            uaid,
            chid,
        );
    }

    // Expired messages which are still in flight stay until their ack is
    // overdue, that's how connections which went silent are noticed.
    expire(now: number) {
        this.#sql.exec(
            'DELETE FROM messages WHERE expires_at <= ? AND sent_at <= ?',
            now,
            now - this.#limits.ackTimeoutMs,
        );
    }

    nextExpiry() {
        return this.#number('SELECT min(expires_at) AS n FROM messages') ??
            Infinity;
    }
}
