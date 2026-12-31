import { createServer, type Server } from 'node:net';

export interface FakeBox { uidValidity: number; mails: { uid: number; date: string; raw: string }[]; password: string; commands: string[]; server: Server; port: number }
/** Le strict nécessaire du protocole IMAP pour lire une boîte. */
export async function startImap(password: string): Promise<FakeBox> {
  const box: FakeBox = { uidValidity: 7, mails: [], password, commands: [], server: null as any, port: 0 };
  box.server = createServer((s) => {
    let buf = '';
    s.on('error', () => {}); s.write('* OK factice\r\n');
    s.on('data', (d) => {
      buf += d.toString('latin1');
      for (let i; (i = buf.indexOf('\r\n')) >= 0;) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2); box.commands.push(line);
        const [tag, ...rest] = line.split(' '), cmd = rest.join(' '), ok = (text = 'fait') => s.write(`${tag} OK ${text}\r\n`);
        if (/^CAPABILITY/i.test(cmd)) { s.write('* CAPABILITY IMAP4rev1\r\n'); ok(); }
        else if (/^LOGIN/i.test(cmd)) { if (cmd.includes(box.password)) ok(); else s.write(`${tag} NO [AUTHENTICATIONFAILED] refus de ${cmd}\r\n`); }
        else if (/^LIST/i.test(cmd)) { s.write(/"INBOX"$/.test(cmd) ? '* LIST () "/" INBOX\r\n' : /"" ""$/.test(cmd) ? '* LIST (\\Noselect) "/" ""\r\n' : ''); ok(); }
        else if (/^(EXAMINE|SELECT)/i.test(cmd)) {
          if (!/ "?INBOX"?$/i.test(cmd)) { s.write(`${tag} NO dossier inconnu\r\n`); continue; }
          s.write(`* ${box.mails.length} EXISTS\r\n* OK [UIDVALIDITY ${box.uidValidity}] ok\r\n* OK [UIDNEXT ${(box.mails.at(-1)?.uid ?? 0) + 1}] ok\r\n`); ok('[READ-ONLY] fait');
        } else if (/^UID SEARCH/i.test(cmd)) {
          const from = Number(/UID (\d+):\*/.exec(cmd.slice(10))?.[1] ?? 0);
          const uids = box.mails.map((m) => m.uid), hit = uids.filter((u) => u >= from);
          s.write(`* SEARCH ${(hit.length ? hit : uids.slice(-1)).join(' ')}\r\n`); ok();
        } else if (/^UID FETCH/i.test(cmd)) {
          const set = cmd.split(' ')[2]!.split(',').flatMap((r) => { const [a, b] = r.split(':').map(Number); return Array.from({ length: (b ?? a!) - a! + 1 }, (_, n) => a! + n); });
          box.mails.forEach((m, n) => {
            if (!set.includes(m.uid)) return;
            const head = /BODY\.PEEK\[HEADER\]/i.test(cmd), data = Buffer.from(head ? m.raw.split('\r\n\r\n')[0] + '\r\n\r\n' : m.raw);
            s.write(`* ${n + 1} FETCH (UID ${m.uid} INTERNALDATE "${m.date}" BODY[${head ? 'HEADER' : ''}]${head ? '' : '<0>'} {${data.length}}\r\n`); s.write(data); s.write(')\r\n');
          });
          ok();
        } else if (/^LOGOUT/i.test(cmd)) { s.write('* BYE\r\n'); ok(); s.end(); } else ok();
      }
    });
  });
  await new Promise<void>((r) => box.server.listen(0, '127.0.0.1', r));
  box.port = (box.server.address() as any).port;
  return box;
}
