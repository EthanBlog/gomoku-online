const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const PORT = process.env.PORT || 3000;
const rooms = new Map();
const root = path.join(__dirname, 'public');

function send(ws, type, data = {}) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type, ...data }));
}
function broadcast(room, type, data = {}) {
  for (const player of room.players) send(player.ws, type, data);
}
function roomSnapshot(room) {
  return { code: room.code, board: room.board, turn: room.turn, players: room.players.length,
    myColor: null, status: room.status, winner: room.winner, history: room.history };
}
function winAt(board, r, c, color) {
  const dirs = [[1,0],[0,1],[1,1],[1,-1]];
  return dirs.some(([dr,dc]) => {
    let n = 1;
    for (const sign of [-1,1]) {
      let y=r+dr*sign, x=c+dc*sign;
      while (y>=0 && y<15 && x>=0 && x<15 && board[y][x]===color) {
        n++; y+=dr*sign; x+=dc*sign;
      }
    }
    return n>=5;
  });
}
function leave(ws) {
  const code = ws.roomCode;
  if (!code) return;
  const room = rooms.get(code);
  ws.roomCode = null;
  if (!room) return;
  room.players = room.players.filter(p => p.ws !== ws);
  if (room.players.length === 0) rooms.delete(code);
  else {
    broadcast(room, 'chat', {sender:'系统', text:'对手离开了房间', system:true});
    // Keep the remaining player's color; the next entrant receives the other color.
    broadcast(room, 'opponent_left', { players: room.players.length });
  }
}
const server = http.createServer((req,res) => {
  const pathname = decodeURIComponent((req.url || '/').split('?')[0]);
  const requested = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.resolve(root, requested);
  if (!file.startsWith(root + path.sep) && file !== path.join(root, 'index.html')) {
    res.writeHead(403); return res.end('Forbidden');
  }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    const ext = path.extname(file);
    const types = { '.html':'text/html; charset=utf-8', '.css':'text/css', '.js':'text/javascript' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' });
    res.end(data);
  });
});
const wss = new WebSocket.Server({ server });
wss.on('connection', ws => {
  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return send(ws,'error',{message:'无效消息'}); }
    if (msg.type === 'create' || msg.type === 'join') {
      if (ws.roomCode) leave(ws);
      let code = String(msg.code || '').trim().toUpperCase();
      if (msg.type === 'create') {
        do { code = Math.random().toString(36).slice(2,7).toUpperCase(); } while (rooms.has(code));
        const room = { code, board:Array.from({length:15},()=>Array(15).fill(null)), turn:'black',
          players:[{ws,color:'black'}], status:'playing', winner:null, history:[], chatMessages:[] };
        rooms.set(code, room); ws.roomCode = code;
        return send(ws,'joined',{...roomSnapshot(room),myColor:'black'});
      }
      const room = rooms.get(code);
      if (!room) return send(ws,'error',{message:'房间不存在，请检查房间码'});
      if (room.players.length >= 2) return send(ws,'error',{message:'房间已满'});
      const color = room.players[0].color === 'black' ? 'white' : 'black';
      room.players.push({ws,color}); ws.roomCode = code;
      broadcast(room,'state',{...roomSnapshot(room)});
      send(ws,'joined',{...roomSnapshot(room),myColor:color});
      send(ws,'chat_history',{messages:room.chatMessages.slice(-40)});
      broadcast(room,'chat',{sender:'系统',text:(color==='black'?'黑棋':'白棋')+'加入了房间',system:true});
      return;
    }
    const room = rooms.get(ws.roomCode);
    if (!room) return send(ws,'error',{message:'请先加入房间'});
    const player = room.players.find(p=>p.ws===ws);
    if (!player) return;
    if (msg.type === 'chat') {
      const text = typeof msg.text === 'string' ? msg.text.trim().slice(0,200) : '';
      if (!text) return;
      const message = { sender: player.color, text, time: Date.now() };
      room.chatMessages.push(message);
      if (room.chatMessages.length > 100) room.chatMessages.shift();
      broadcast(room, 'chat', message);
    } else if (msg.type === 'move') {
      const {r,c}=msg;
      if (room.status!=='playing' || player.color!==room.turn || !Number.isInteger(r) || !Number.isInteger(c) ||
          r<0 || r>=15 || c<0 || c>=15 || room.board[r][c]) return;
      room.history.push({r,c,color:player.color});
      room.board[r][c]=player.color;
      if (winAt(room.board,r,c,player.color)) { room.status='finished'; room.winner=player.color; }
      else if (room.history.length===225) room.status='draw';
      else room.turn = player.color==='black'?'white':'black';
      broadcast(room,'state',{...roomSnapshot(room),lastMove:{r,c}});
    } else if (msg.type === 'undo_request') {
      const opponent=room.players.find(p=>p.ws!==ws);
      if (!opponent || !room.history.length) return send(ws,'error',{message:'当前无法悔棋'});
      room.undoRequester=ws; send(opponent.ws,'undo_request');
    } else if (msg.type === 'undo_reply') {
      if (!room.undoRequester || room.undoRequester===ws) return;
      if (msg.accept && room.history.length) {
        const last=room.history.pop(); room.board[last.r][last.c]=null;
        room.turn=last.color; room.status='playing'; room.winner=null;
      }
      room.undoRequester=null;
      broadcast(room,'state',{...roomSnapshot(room)});
      broadcast(room,'undo_result',{accepted:!!msg.accept});
    } else if (msg.type === 'restart') {
      room.board=Array.from({length:15},()=>Array(15).fill(null)); room.turn='black';
      room.status='playing'; room.winner=null; room.history=[]; room.undoRequester=null;
      broadcast(room,'state',{...roomSnapshot(room)});
    } else if (msg.type === 'leave') {
      leave(ws); send(ws,'left');
    }
  });
  ws.on('close',()=>leave(ws));
});
server.listen(PORT,'0.0.0.0',()=>console.log('Gomoku server listening on '+PORT));
