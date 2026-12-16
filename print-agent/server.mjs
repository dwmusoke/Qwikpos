// Qwickpos LAN print agent — zero dependencies (Node >= 18 built-ins only).
//
// Listens on 127.0.0.1:9123 for POST /print { dataBase64, ip? } and forwards
// the raw ESC/POS bytes to a network thermal printer on port 9100.
// The POS (browser) POSTs receipts built by buildEscPosReceipt() in
// uganda-pos-core.js when Settings -> Document Templates -> Thermal
// Printer mode is set to "Direct ESC/POS via agent".
//
// Run on the till PC / shop laptop (must be on the same LAN as the printer):
//   node print-agent/server.mjs
// Env:
//   PRINTER_IP          default printer IP (default 192.168.1.50)
//   PRINT_AGENT_PORT    listen port (default 9123)
// Windows users: run inside a terminal kept open, or wrap with
// `nodew` / a shortcut. Bind is localhost-only on purpose — do not
// expose this port beyond the till device.
import http from "node:http";
import net from "node:net";

const PORT = Number(process.env.PRINT_AGENT_PORT || 9123);
const DEFAULT_IP = process.env.PRINTER_IP || "192.168.1.50";

function sendJson(res, code, obj) {
  if (res.writableEnded) return;
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }

  if (req.method === "GET" && req.url === "/health") {
    return sendJson(res, 200, { ok: true, printerIp: DEFAULT_IP });
  }

  if (req.method === "POST" && req.url === "/print") {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let parsed;
      try {
        parsed = JSON.parse(body || "{}");
      } catch {
        return sendJson(res, 400, { ok: false, error: "Invalid JSON body" });
      }
      const { dataBase64, ip } = parsed;
      if (!dataBase64) return sendJson(res, 400, { ok: false, error: "dataBase64 required" });

      let bytes;
      try {
        bytes = Buffer.from(dataBase64, "base64");
      } catch {
        return sendJson(res, 400, { ok: false, error: "Invalid base64 payload" });
      }

      const target = ip || DEFAULT_IP;
      const sock = net.connect(9100, target);
      const timer = setTimeout(() => {
        sock.destroy();
        sendJson(res, 504, { ok: false, error: `Printer ${target}:9100 timed out` });
      }, 8000);

      sock.on("connect", () => {
        sock.write(bytes, () => {
          clearTimeout(timer);
          sock.end();
          sendJson(res, 200, { ok: true, bytes: bytes.length, printerIp: target });
        });
      });
      sock.on("error", (e) => {
        clearTimeout(timer);
        sendJson(res, 502, { ok: false, error: `Cannot reach printer ${target}:9100 — ${e.message}` });
      });
    });
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("not found");
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Qwickpos print agent on http://127.0.0.1:${PORT} -> printer ${DEFAULT_IP}:9100`);
});
