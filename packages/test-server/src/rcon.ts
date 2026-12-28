// MinecraftサーバーのRCONクライアント。DevBotのbin/mc.mtsから移した。
import net from "node:net";

export type RconOptions = { host: string; port: number; password: string };

export type Rcon = {
  /** コマンドを1つ実行し、サーバーの返答を返す。返答が4096バイトを超えると途中で切れる。 */
  send(command: string): Promise<string>;
  close(): void;
};

const LOGIN = 3;
const COMMAND = 2;
const TIMEOUT_MS = 10_000;

function packet(id: number, type: number, body: string): Buffer {
  const payload = Buffer.from(`${body}\0\0`, "utf8");
  const buf = Buffer.alloc(12 + payload.length);
  buf.writeInt32LE(8 + payload.length, 0);
  buf.writeInt32LE(id, 4);
  buf.writeInt32LE(type, 8);
  payload.copy(buf, 12);
  return buf;
}

export async function connectRcon({ host, port, password }: RconOptions): Promise<Rcon> {
  const socket = net.connect(port, host);
  let buffer: Buffer = Buffer.alloc(0);
  let nextId = 1;
  let failure: Error | undefined;
  let waiting: { resolve(reply: { id: number; body: string }): void; reject(err: Error): void } | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  const fail = (err: Error) => {
    failure ??= err;
    waiting?.reject(failure);
    waiting = undefined;
    socket.destroy();
  };
  socket.on("error", fail);
  socket.on("close", () => fail(new Error("RCONの接続が切れた")));
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const end = 4 + buffer.readInt32LE(0);
      if (buffer.length < end) break;
      const reply = { id: buffer.readInt32LE(4), body: buffer.toString("utf8", 12, end - 2) };
      buffer = buffer.subarray(end);
      waiting?.resolve(reply);
      waiting = undefined;
    }
  });

  // 返答がどのコマンドのものか取り違えないように、1つずつ送って返答を待つ。
  const request = (type: number, body: string): Promise<{ id: number; body: string }> => {
    const result = queue.then(
      () =>
        new Promise<{ id: number; body: string }>((resolve, reject) => {
          if (failure) return reject(failure);
          const timer = setTimeout(() => fail(new Error("RCONの返答が時間内に来なかった")), TIMEOUT_MS);
          waiting = {
            resolve: (reply) => {
              clearTimeout(timer);
              resolve(reply);
            },
            reject: (err) => {
              clearTimeout(timer);
              reject(err);
            },
          };
          socket.write(packet(nextId++, type, body));
        }),
    );
    queue = result.catch(() => {});
    return result;
  };

  const login = await request(LOGIN, password);
  if (login.id === -1) {
    socket.destroy();
    throw new Error("RCONのパスワードが違う");
  }
  return {
    send: async (command) => (await request(COMMAND, command)).body,
    close: () => {
      socket.destroy();
    },
  };
}
