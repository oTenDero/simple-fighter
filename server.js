const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const WIDTH = 800, HEIGHT = 400, GROUND_Y = 330;
const PLAYER_W = 40, PLAYER_H = 60;
const GRAVITY = 0.8, JUMP_FORCE = -15, SPEED = 6;
const COLORS = ['#ff5252', '#448aff', '#69f0ae', '#ffd740'];

const players = {};

wss.on('connection', (ws) => {
  if (Object.keys(players).length >= 4) {
    ws.send(JSON.stringify({ type: 'full' }));
    ws.close();
    return;
  }

  const id = Math.random().toString(36).substring(2, 7);
  const index = Object.keys(players).length;

  players[id] = {
    id,
    x: 150 + index * 150,
    y: GROUND_Y - PLAYER_H,
    vx: 0,
    vy: 0,
    hp: 100,
    facing: 1,
    attackTimer: 0,
    hitCooldown: 0,
    color: COLORS[index % COLORS.length],
    inputs: { left: false, right: false, up: false, attack: false }
  };

  ws.send(JSON.stringify({ type: 'init', id }));

  ws.on('message', (msg) => {
    try {
      const data = JSON.parse(msg);
      if (data.type === 'input' && players[id]) {
        players[id].inputs = data.inputs;
      } else if (data.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', time: data.time }));
      }
    } catch (e) {}
  });

  ws.on('close', () => {
    delete players[id];
  });
});

setInterval(() => {
  const ids = Object.keys(players);

  for (const id of ids) {
    const p = players[id];
    if (p.hp <= 0) {
      p.deadTimer = (p.deadTimer || 60) - 1;
      if (p.deadTimer <= 0) {
        p.hp = 100;
        p.x = 100 + Math.random() * 600;
        p.y = 50;
        p.deadTimer = 0;
      }
      continue;
    }

    p.vx = 0;
    if (p.inputs.left) { p.vx = -SPEED; p.facing = -1; }
    if (p.inputs.right) { p.vx = SPEED; p.facing = 1; }

    const onGround = p.y >= GROUND_Y - PLAYER_H;
    if (p.inputs.up && onGround) {
      p.vy = JUMP_FORCE;
    }
    p.vy += GRAVITY;
    p.x += p.vx;
    p.y += p.vy;

    if (p.x < 0) p.x = 0;
    if (p.x > WIDTH - PLAYER_W) p.x = WIDTH - PLAYER_W;
    if (p.y >= GROUND_Y - PLAYER_H) {
      p.y = GROUND_Y - PLAYER_H;
      p.vy = 0;
    }

    if (p.hitCooldown > 0) p.hitCooldown--;
    if (p.attackTimer > 0) p.attackTimer--;

    if (p.inputs.attack && p.hitCooldown === 0) {
      p.attackTimer = 8;
      p.hitCooldown = 18;

      const hitX = p.facing === 1 ? p.x + PLAYER_W : p.x - 45;
      const hitY = p.y + 10;
      const hitW = 45, hitH = 40;

      for (const targetId of ids) {
        if (targetId === id) continue;
        const t = players[targetId];
        if (t.hp > 0 &&
            hitX < t.x + PLAYER_W && hitX + hitW > t.x &&
            hitY < t.y + PLAYER_H && hitY + hitH > t.y) {
          t.hp = Math.max(0, t.hp - 15);
          t.vy = -6;
          t.x += p.facing * 20;
        }
      }
    }
  }

  const stateMsg = JSON.stringify({ type: 'state', players });
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(stateMsg);
    }
  });
}, 1000 / 30);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
