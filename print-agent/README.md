# Qwickpos print agent (direct ESC/POS thermal printing)

Browsers cannot open raw TCP connections to LAN thermal printers
(port 9100), so direct printing goes through this tiny local agent:
the POS POSTs ESC/POS bytes to `http://127.0.0.1:9123/print`, and the
agent forwards them to your network printer. Zero dependencies — only
Node.js ≥ 18 on the till PC / shop laptop.

## Run it

```
node print-agent/server.mjs
```

Environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `PRINTER_IP` | `192.168.1.50` | Default printer IP on the shop LAN |
| `PRINT_AGENT_PORT` | `9123` | Listen port (localhost only) |

Windows: keep the terminal open, or create a shortcut:
`nodew print-agent\server.mjs` (no console window). macOS/Linux: run
under `nohup`/`pm2`/systemd as you prefer. The agent binds to
`127.0.0.1` only — don't expose it beyond the till device.

## Configure Qwickpos

Settings → Document Templates → **Thermal Printer (direct ESC/POS)**:

- **Print mode:** Direct ESC/POS via agent
- **Print agent URL:** `http://127.0.0.1:9123` (default)
- **Printer IP:** optional per-device override (else agent default)
- **Kick cash drawer:** appends the drawer-kick ESC/POS command
- **Send test print** to verify end-to-end

When direct mode fails (agent down, printer offline), the POS falls
back to the browser thermal print automatically and tells you.

## Troubleshooting

- `GET http://127.0.0.1:9123/health` should return `{"ok":true,...}`
- Printer must accept raw ESC/POS on TCP 9100 (most LAN thermal
  printers do; enable "Network printer / ESC/POS" in its settings and
  give it a fixed IP on the same subnet)
- Windows Firewall: allow Node.js outbound on your private network
  when prompted (first run)
- Text receipts are fixed-width (42 cols @80mm, 32 @58mm) in UTF-8;
  logos and QR images don't render in text mode — FDN/anti-fake codes
  print as text. Use Browser Print mode when you need the QR image.
