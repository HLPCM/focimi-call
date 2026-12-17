const http = require('http');
const https = require('https');
const { URL } = require('url');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const NTFY_TOPIC = process.env.NTFY_TOPIC || '';
const PUBLIC_URL = process.env.PUBLIC_URL || '';

const rooms = new Map(); // room -> { esp, phone, pendingCallTs, pendingCallMsg, incomingToEspTs, incomingCaller }

function getRoom(name) {
  if (!rooms.has(name)) {
    rooms.set(name, {
      esp: null,
      phone: null,
      pendingCallTs: 0,
      pendingCallMsg: 'CALL',
      incomingToEspTs: 0,
      incomingCaller: ''
    });
  }
  return rooms.get(name);
}

function safeSend(ws, data, isBin = false) {
  if (ws && ws.readyState === 1) ws.send(data, { binary: isBin });
}

function sendPushNotify(roomName, callMsg = 'CALL') {
  if (!NTFY_TOPIC) return;
  let who = 'dien thoai';
  if (callMsg.endsWith('CHA')) who = 'Cha';
  else if (callMsg.endsWith('ME')) who = 'Me';

  const callLink = PUBLIC_URL ? `${PUBLIC_URL}/?room=${encodeURIComponent(roomName)}&auto=1` : '';
  const req = https.request(`https://ntfy.sh/${encodeURIComponent(NTFY_TOPIC)}`, {
    method: 'POST',
    headers: {
      'Title': `Man hinh dang goi ${who}!`,
      'Priority': 'urgent',
      'Tags': 'telephone_receiver',
      ...(callLink ? { 'Click': callLink } : {})
    }
  });
  req.on('error', () => {});
  req.write(`Phong [${roomName}] dang goi ${who}. Bam vao day de nghe may!`);
  req.end();
}

const PHONE_HTML = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<meta name="apple-mobile-web-app-capable" content="yes">
<title>Focimi Call</title>
<style>
  *{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,sans-serif}
  body{margin:0;min-height:100vh;background:#090d16;color:#f1f5f9;display:flex;align-items:center;justify-content:center;padding:16px}
  .card{width:100%;max-width:380px;background:#131a26;border:1px solid #232d3f;border-radius:24px;padding:24px;text-align:center}
  .badge{display:inline-block;padding:6px 12px;border-radius:99px;font-size:13px;background:#1e293b;margin-bottom:16px}
  .ok{color:#4ade80}.err{color:#f87171}.warn{color:#facc15}
  .stat{font-size:20px;font-weight:700;margin:8px 0}
  .time{font-size:36px;font-weight:700;color:#fef08a;font-variant-numeric:tabular-nums;margin:10px 0 24px}
  .row{display:flex;gap:12px;justify-content:center;flex-wrap:wrap}
  button{border:none;border-radius:16px;padding:15px 22px;font-size:16px;font-weight:700;color:#fff;cursor:pointer;min-width:135px}
  .b-green{background:#16a34a}.b-red{background:#dc2626}.b-gray{background:#334155}.b-amber{background:#d97706}
  .hide{display:none}
  .sub{font-size:12px;color:#64748b;margin-top:18px}
</style>
</head>
<body>
<div class="card">
  <div id="conn" class="badge warn">Đang kết nối server...</div>
  <div id="espStat" style="font-size:13px;color:#94a3b8;margin-bottom:8px">Màn hình ESP32: Chưa thấy</div>
  <div id="stat" class="stat">Sẵn sàng gọi màn hình</div>
  <div id="time" class="time">00:00</div>
  <div class="row">
    <button id="btnCall" class="b-green" onclick="onCall()">📞 Gọi màn hình</button>
    <button id="btnAns"  class="b-green hide" onclick="onAccept()">📞 Nghe máy</button>
    <button id="btnMute" class="b-gray hide" onclick="onMute()">🎤 Bật Mic</button>
    <button id="btnHang" class="b-red hide" onclick="onHangup()">✖ Kết thúc</button>
  </div>
  <div class="sub" id="roomLbl"></div>
</div>
<script>
const params = new URLSearchParams(location.search);
let ROOM = params.get('room');
if (!ROOM) {
  ROOM = 'gia_dinh';
  history.replaceState(null, '', '/?room=gia_dinh');
}
document.getElementById('roomLbl').textContent = 'Phòng: ' + ROOM;

let ws = null, state = 'IDLE', muted = false, espOnline = false;
let incomingLabel = 'MÀN HÌNH';
let actx = null, micStream = null, micNode = null, micMuteGain = null, spkGain = null, nextPlay = 0;
let callT0 = 0, timerId = null, ringId = null, wakeLock = null;

function linear2ulaw(pcm) {
  const BIAS = 0x84, CLIP = 32635;
  let sign = pcm < 0 ? 0x80 : 0;
  if (pcm < 0) pcm = -pcm;
  if (pcm > CLIP) pcm = CLIP;
  pcm += BIAS;
  let exp = 7;
  for (let mask = 0x4000; (pcm & mask) === 0 && exp > 0; exp--, mask >>= 1) {}
  const mant = (pcm >> (exp + 3)) & 0x0F;
  return (~(sign | (exp << 4) | mant)) & 0xFF;
}
function ulaw2linear(u) {
  u = (~u) & 0xFF;
  let t = ((u & 0x0F) << 3) + 0x84;
  t <<= ((u & 0x70) >> 4);
  return (u & 0x80) ? (0x84 - t) : (t - 0x84);
}

function playRingTone() {
  stopRingTone();
  ringId = setInterval(() => {
    try {
      const c = actx || new (window.AudioContext || window.webkitAudioContext)();
      actx = c;
      if (c.state === 'suspended') return;
      const o = c.createOscillator(), g = c.createGain();
      o.type = 'sine'; o.frequency.value = 880;
      g.gain.setValueAtTime(0.15, c.currentTime);
      g.gain.exponentialRampToValueAtTime(0.001, c.currentTime + 0.35);
      o.connect(g); g.connect(c.destination);
      o.start(); o.stop(c.currentTime + 0.36);
    } catch (_) {}
  }, 1200);
}
function stopRingTone() { if (ringId) { clearInterval(ringId); ringId = null; } }

function ui() {
  const s = document.getElementById('stat');
  const bC = document.getElementById('btnCall'), bA = document.getElementById('btnAns');
  const bM = document.getElementById('btnMute'), bH = document.getElementById('btnHang');
  document.getElementById('espStat').innerHTML = espOnline
    ? 'Màn hình ESP32: <b class="ok">Đang Online</b>'
    : 'Màn hình ESP32: <b class="err">Offline</b>';
  bC.classList.add('hide'); bA.classList.add('hide'); bM.classList.add('hide'); bH.classList.add('hide');
  if (state === 'IDLE') {
    s.textContent = 'Sẵn sàng gọi màn hình';
    document.getElementById('time').textContent = '00:00';
    bC.classList.remove('hide');
  } else if (state === 'OUT') {
    s.textContent = 'Đang đổ chuông màn hình...';
    bH.classList.remove('hide');
  } else if (state === 'IN') {
    s.textContent = '🔔 ' + incomingLabel + ' ĐANG GỌI ĐẾN!';
    bA.classList.remove('hide'); bH.classList.remove('hide');
  } else if (state === 'ACTIVE') {
    s.textContent = 'Đang đàm thoại 2 chiều';
    bM.classList.remove('hide'); bH.classList.remove('hide');
    bM.textContent = muted ? '🔇 Đang tắt Mic' : '🎤 Bật Mic';
    bM.className = muted ? 'b-amber' : 'b-gray';
  }
}

async function prepareAudio() {
  stopRingTone();
  if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
  if (actx.state === 'suspended') await actx.resume();
  if (!spkGain) {
    spkGain = actx.createGain();
    spkGain.gain.value = 1.6;
    spkGain.connect(actx.destination);
  }
  nextPlay = actx.currentTime + 0.06;

  if (!micStream) {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }
    });
  }
  if (!micNode) {
    const src = actx.createMediaStreamSource(micStream);
    const proc = actx.createScriptProcessor(2048, 1, 1);
    micMuteGain = actx.createGain();
    micMuteGain.gain.value = 0;

    const ratio = actx.sampleRate / 8000;
    let acc = [], phase = 0;

    proc.onaudioprocess = (ev) => {
      if (state !== 'ACTIVE' || !ws || ws.readyState !== 1) return;
      const inp = ev.inputBuffer.getChannelData(0);
      while (phase < inp.length) {
        const idx = Math.floor(phase);
        const frac = phase - idx;
        const s0 = inp[idx], s1 = inp[Math.min(idx + 1, inp.length - 1)];
        const sample = muted ? 0 : (s0 + (s1 - s0) * frac);
        const pcm = Math.max(-32767, Math.min(32767, Math.round(sample * 32767)));
        acc.push(linear2ulaw(pcm));
        phase += ratio;
      }
      phase -= inp.length;
      while (acc.length >= 480) {
        ws.send(new Uint8Array(acc.splice(0, 480)));
      }
    };
    src.connect(proc);
    proc.connect(micMuteGain);
    micMuteGain.connect(actx.destination);
    micNode = proc;
  }

  try {
    if (navigator.wakeLock && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch (_) {}
}

function startCallTimer() {
  if (timerId) clearInterval(timerId);
  callT0 = Date.now();
  timerId = setInterval(() => {
    const sec = Math.floor((Date.now() - callT0) / 1000);
    document.getElementById('time').textContent =
      String(Math.floor(sec / 60)).padStart(2, '0') + ':' + String(sec % 60).padStart(2, '0');
  }, 500);
}

function stopAudio() {
  stopRingTone();
  if (timerId) { clearInterval(timerId); timerId = null; }
  if (micNode) { try { micNode.disconnect(); } catch (_) {} micNode = null; }
  if (micMuteGain) { try { micMuteGain.disconnect(); } catch (_) {} micMuteGain = null; }
  if (micStream) { micStream.getTracks().forEach(t => t.stop()); micStream = null; }
  if (wakeLock) { try { wakeLock.release(); } catch (_) {} wakeLock = null; }
}

function playIncoming(buf) {
  if (!actx || state !== 'ACTIVE') return;
  try {
    const u8 = new Uint8Array(buf);
    const outRate = actx.sampleRate;
    const ratio = outRate / 8000;
    const outLen = Math.max(1, Math.floor(u8.length * ratio));
    const ab = actx.createBuffer(1, outLen, outRate);
    const ch = ab.getChannelData(0);
    for (let i = 0; i < outLen; i++) {
      const pos = i / ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = ulaw2linear(u8[idx]) / 32768;
      const s1 = ulaw2linear(u8[Math.min(idx + 1, u8.length - 1)]) / 32768;
      ch[i] = s0 + (s1 - s0) * frac;
    }
    const src = actx.createBufferSource();
    src.buffer = ab;
    src.connect(spkGain || actx.destination);
    const now = actx.currentTime;
    if (nextPlay < now || nextPlay > now + 0.35) nextPlay = now + 0.06;
    src.start(nextPlay);
    nextPlay += ab.duration;
  } catch (_) {}
}

async function onCall() {
  if (!ws || ws.readyState !== 1) return;
  try {
    await prepareAudio();
    state = 'OUT'; ui();
    ws.send('CALL');
  } catch (e) {
    alert('Cần cấp quyền Micro trên trình duyệt để gọi điện!');
    stopAudio();
  }
}

async function onAccept() {
  if (!ws || ws.readyState !== 1) return;
  try {
    await prepareAudio();
    state = 'ACTIVE'; muted = false; ui();
    startCallTimer();
    ws.send('ACCEPT');
  } catch (e) {
    alert('Cần cấp quyền Micro để đàm thoại!');
    onHangup();
  }
}

function onMute() { muted = !muted; ui(); }

function onHangup() {
  if (ws && ws.readyState === 1 && state !== 'IDLE') ws.send('HANGUP');
  stopAudio(); state = 'IDLE'; muted = false; ui();
}

function connect() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(proto + '//' + location.host + '/ws?room=' + encodeURIComponent(ROOM) + '&role=phone');
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => {
    const c = document.getElementById('conn');
    c.textContent = 'Server: Đã kết nối'; c.className = 'badge ok';
  };
  ws.onclose = () => {
    const c = document.getElementById('conn');
    c.textContent = 'Mất kết nối, đang thử lại...'; c.className = 'badge err';
    stopAudio(); state = 'IDLE'; espOnline = false; ui();
    setTimeout(connect, 2500);
  };
  ws.onmessage = async (ev) => {
    if (typeof ev.data !== 'string') { playIncoming(ev.data); return; }
    const m = ev.data;
    if (m === 'ESP_ON')  { espOnline = true; ui(); }
    if (m === 'ESP_OFF') { espOnline = false; ui(); }
    if ((m === 'CALL' || m.startsWith('CALL:')) && state === 'IDLE') {
      if (m.endsWith('CHA')) incomingLabel = 'MÀN HÌNH GỌI CHA';
      else if (m.endsWith('ME')) incomingLabel = 'MÀN HÌNH GỌI MẸ';
      else incomingLabel = 'MÀN HÌNH';
      state = 'IN'; ui(); playRingTone();
    }
    if (m === 'ACCEPT' && state === 'OUT') {
      state = 'ACTIVE'; muted = false; ui();
      if (actx && actx.state === 'suspended') { try { await actx.resume(); } catch (_) {} }
      startCallTimer();
    }
    if (m === 'HANGUP') { stopAudio(); state = 'IDLE'; muted = false; ui(); }
  };
}
setInterval(() => { if (ws && ws.readyState === 1) ws.send('PING'); }, 25000);
connect(); ui();
</script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200); res.end('OK'); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(PHONE_HTML);
});

const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws, req) => {
  const u = new URL(req.url, `http://${req.headers.host}`);
  const roomName = u.searchParams.get('room') || 'gia_dinh';
  const role = u.searchParams.get('role') === 'esp' ? 'esp' : 'phone';
  const room = getRoom(roomName);

  if (room[role] && room[role] !== ws) {
    try { room[role].close(); } catch (_) {}
  }
  room[role] = ws;

  if (role === 'esp') {
    safeSend(room.phone, 'ESP_ON');
    if (room.phone && room.phone.readyState === 1) safeSend(ws, 'PEER_ON');
  } else {
    safeSend(room.esp, 'PEER_ON');
    if (room.esp && room.esp.readyState === 1) {
      safeSend(ws, 'ESP_ON');
      if (Date.now() - room.pendingCallTs < 90000) safeSend(ws, room.pendingCallMsg || 'CALL');
    }
  }

  ws.on('message', (data, isBinary) => {
    const peer = role === 'esp' ? room.phone : room.esp;
    if (isBinary) {
      safeSend(peer, data, true);
      return;
    }
    const txt = data.toString();
    if (txt === 'PING') { safeSend(ws, 'PONG'); return; }
    if ((txt === 'CALL' || txt.startsWith('CALL:')) && role === 'esp') {
      room.pendingCallTs = Date.now();
      room.pendingCallMsg = txt;
      sendPushNotify(roomName, txt);
    } else if (role === 'phone') {
      if (txt === 'CALL' || txt.startsWith('CALL:')) {
        room.incomingToEspTs = Date.now();
        if (txt.endsWith(':CHA')) room.incomingCaller = 'CHA';
        else if (txt.endsWith(':ME')) room.incomingCaller = 'ME';
        else room.incomingCaller = 'CHA';
      } else if (txt === 'ACCEPT' || txt === 'HANGUP') {
        room.incomingToEspTs = 0;
        room.incomingCaller = '';
      }
    }
    if (txt === 'ACCEPT' || txt === 'HANGUP') {
      room.pendingCallTs = 0;
    }
    safeSend(peer, txt, false);
  });

  ws.on('close', () => {
    if (room[role] === ws) room[role] = null;
    const peer = role === 'esp' ? room.phone : room.esp;
    if (role === 'esp') {
      room.pendingCallTs = 0;
      safeSend(peer, 'ESP_OFF');
    } else {
      const hasPendingIncoming =
        room.incomingToEspTs > 0 && (Date.now() - room.incomingToEspTs < 90000);
      if (hasPendingIncoming) {
        const tag = room.incomingCaller === 'ME' ? 'MISSED:ME' : 'MISSED:CHA';
        safeSend(peer, tag);
      }
      room.incomingToEspTs = 0;
      room.incomingCaller = '';
      safeSend(peer, 'PEER_OFF');
    }
    safeSend(peer, 'HANGUP');
  });
});

server.listen(PORT, () => console.log('Focimi Call Server listening on port', PORT));
