const express = require('express');
const http = require('http');
const { Server } = require("socket.io");
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    pingTimeout: 20000,
    pingInterval: 10000,
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

const DEFAULT_ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'turn:openrelay.metered.ca:80', username: 'openrelayproject', credential: 'openrelayprojectsecret' },
    { urls: 'turn:openrelay.metered.ca:80?transport=tcp', username: 'openrelayproject', credential: 'openrelayprojectsecret' },
    { urls: 'turn:openrelay.metered.ca:443', username: 'openrelayproject', credential: 'openrelayprojectsecret' },
    { urls: 'turns:openrelay.metered.ca:443?transport=tcp', username: 'openrelayproject', credential: 'openrelayprojectsecret' }
];

app.get('/api/ice-servers', async (_req, res) => {
    const meteredApp = process.env.METERED_APP_NAME;
    const meteredKey = process.env.METERED_API_KEY;
    if (meteredApp && meteredKey && typeof fetch === 'function') {
        try {
            const resp = await fetch(`https://${encodeURIComponent(meteredApp)}.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(meteredKey)}`);
            if (resp.ok) {
                const iceServers = await resp.json();
                if (Array.isArray(iceServers) && iceServers.length > 0) {
                    return res.json({ iceServers });
                }
            }
        } catch {}
    }
    res.json({ iceServers: DEFAULT_ICE_SERVERS });
});

app.use(express.static(path.join(__dirname, 'public')));

let waitingQueue = [];

function broadcastOnlineCount() {
    io.emit('update_online_count', { count: io.engine.clientsCount || 0 });
}

function getPartnerSocket(sock) {
    if (!sock.currentRoom) return null;
    const roomClients = io.sockets.adapter.rooms.get(sock.currentRoom);
    if (!roomClients) return null;
    for (const clientId of roomClients) {
        if (clientId !== sock.id) return io.sockets.sockets.get(clientId) || null;
    }
    return null;
}

function leaveCurrentRoom(sock) {
    if (!sock) return;
    waitingQueue = waitingQueue.filter(u => u && u.id !== sock.id);

    if (sock.currentRoom) {
        const roomName = sock.currentRoom;
        const roomClients = io.sockets.adapter.rooms.get(roomName);
        if (roomClients) {
            for (const clientId of roomClients) {
                if (clientId !== sock.id) {
                    const partnerSocket = io.sockets.sockets.get(clientId);
                    sock.lastPartnerId = clientId;
                    if (partnerSocket) {
                        partnerSocket.lastPartnerId = sock.id;
                        partnerSocket.currentRoom = null;
                    }
                }
            }
        }
        sock.to(roomName).emit('partner_left', { room: roomName });
        sock.leave(roomName);
        sock.currentRoom = null;
    }
}

function matchUsers() {
    waitingQueue = waitingQueue.filter(u => u && u.id && io.sockets.sockets.has(u.id));
    if (waitingQueue.length < 2) return;

    const now = Date.now();
    const MIN_EX_WAIT_TIME = 5000;

    for (let i = 0; i < waitingQueue.length; i++) {
        for (let j = i + 1; j < waitingQueue.length; j++) {
            const user1 = waitingQueue[i];
            const user2 = waitingQueue[j];
            if (!user1 || !user2) continue;

            if (user1.language === user2.language) {
                const socket1 = io.sockets.sockets.get(user1.id);
                const socket2 = io.sockets.sockets.get(user2.id);

                if (socket1 && socket2) {
                    if (socket1.blockedPartners?.has(socket2.id) || socket2.blockedPartners?.has(socket1.id)) {
                        continue;
                    }
                    const isExPartner = (socket1.lastPartnerId === socket2.id || socket2.lastPartnerId === socket1.id);
                    if (isExPartner) {
                        const user1Wait = now - (user1.joinedAt || now);
                        const user2Wait = now - (user2.joinedAt || now);
                        if (user1Wait < MIN_EX_WAIT_TIME || user2Wait < MIN_EX_WAIT_TIME) continue;
                    }

                    const roomName = `room_${user1.id}_${user2.id}_${now}`;
                    socket1.join(roomName);
                    socket2.join(roomName);
                    socket1.currentRoom = roomName;
                    socket2.currentRoom = roomName;

                    socket1.emit('matched', { room: roomName, partnerAlias: user2.alias, initiator: true });
                    socket2.emit('matched', { room: roomName, partnerAlias: user1.alias, initiator: false });

                    waitingQueue = waitingQueue.filter(u => u.id !== user1.id && u.id !== user2.id);
                    return matchUsers();
                }
            }
        }
    }
}

setInterval(matchUsers, 1000);

io.on('connection', (socket) => {
    socket.blockedPartners = new Set();
    socket.emit('update_online_count', { count: io.engine.clientsCount });
    broadcastOnlineCount();

    socket.on('join_queue', (data = {}) => {
        leaveCurrentRoom(socket);
        waitingQueue.push({
            id: socket.id,
            language: String(data.language || 'english').toLowerCase(),
            alias: String(data.alias || 'Anonymous').slice(0, 32),
            joinedAt: Date.now()
        });
        matchUsers();
    });

    socket.on('leave_room', () => leaveCurrentRoom(socket));

    socket.on('report_peer', () => {
        const partner = getPartnerSocket(socket);
        if (partner) {
            socket.blockedPartners.add(partner.id);
            partner.blockedPartners.add(socket.id);
        }
        leaveCurrentRoom(socket);
    });

    socket.on('peer_ready', (data) => {
        if (data?.room && socket.currentRoom && data.room === socket.currentRoom) {
            socket.to(socket.currentRoom).emit('peer_ready', { room: socket.currentRoom });
        }
    });

    socket.on('offer', (data) => {
        if (data?.room && socket.currentRoom && data.room === socket.currentRoom && data.offer) {
            socket.to(socket.currentRoom).emit('offer', { room: socket.currentRoom, offer: data.offer });
        }
    });

    socket.on('answer', (data) => {
        if (data?.room && socket.currentRoom && data.room === socket.currentRoom && data.answer) {
            socket.to(socket.currentRoom).emit('answer', { room: socket.currentRoom, answer: data.answer });
        }
    });

    socket.on('ice-candidate', (data) => {
        if (data?.room && socket.currentRoom && data.room === socket.currentRoom && data.candidate) {
            socket.to(socket.currentRoom).emit('ice-candidate', { room: socket.currentRoom, candidate: data.candidate });
        }
    });

    socket.on('send_message', (data) => {
        if (socket.currentRoom && data && typeof data.message === 'string') {
            const msg = data.message.trim().slice(0, 1000);
            if (msg) socket.to(socket.currentRoom).emit('receive_message', { message: msg });
        }
    });

    socket.on('disconnect', () => {
        leaveCurrentRoom(socket);
        broadcastOnlineCount();
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
