import * as Uuid from '../../svc/minipush/lib/util/uuid.ts';

// Everything about a connection is kept in its attachment. That's the only
// place which outlives hibernation, costs no storage writes, and goes away
// together with the connection. It holds 16 KiB, hence the packed channels,
// and slightly fewer of them than upstream's 1024.
export const MAX_CHANNELS = 1000;
const CHID_LEN = 16;

export type Connection = {
    id: string;
    // unset until the browser said hello
    uaid?: string;
    // when to give up on waiting for a hello, unset once it's there
    helloBy?: number;
    // we closed it, whatever still arrives is ignored
    closing?: true;
    channels: Set<string>;
};

type Attachment = Omit<Connection, 'channels'> & { channels: Uint8Array };

export const load = (ws: WebSocket): Connection => {
    const attachment = ws.deserializeAttachment() as Attachment;
    const channels = new Set<string>();
    for (let i = 0; i < attachment.channels.length; i += CHID_LEN) {
        const chid = attachment.channels.subarray(i, i + CHID_LEN);
        channels.add(Uuid.fromBytes(chid));
    }

    return { ...attachment, channels };
};

export const save = (ws: WebSocket, connection: Connection) => {
    const channels = new Uint8Array(connection.channels.size * CHID_LEN);
    let offset = 0;
    for (const chid of connection.channels) {
        channels.set(Uuid.toBytes(chid), offset);
        offset += CHID_LEN;
    }

    const attachment: Attachment = { ...connection, channels };
    ws.serializeAttachment(attachment);
};
