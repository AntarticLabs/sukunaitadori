import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import cors from 'cors';

const app = express();
const server = createServer(app);

// CORS - TÜM SİTELER İÇİN
app.use(cors({
    origin: "*",
    methods: ["GET", "POST", "OPTIONS"],
    credentials: true
}));

app.use(express.json());

// Socket.io - OYUN İÇİN OPTİMİZE
const io = new Server(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    },
    transports: ['websocket', 'polling'],
    pingTimeout: 60000,
    pingInterval: 25000,
    connectionStateRecovery: {
        maxDisconnectionDuration: 2 * 60 * 1000, // 2 dakika
        skipMiddlewares: true
    }
});

// ==================== OYUN SİSTEMİ ====================
const rooms = new Map();
const PLAYER_LIMIT = 8;
const LAPS = 3;

// Oda kodu üret (6 karakter)
function generateRoomCode() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let code = '';
    for (let i = 0; i < 6; i++) {
        code += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return rooms.has(code) ? generateRoomCode() : code;
}

// Fizik sabitleri (tüm oyunculara gönderilecek)
const GAME_PHYSICS = {
    maxSpeed: 90,
    engineForce: 5000,
    nitroForce: 10000,
    brakeForce: 100,
    maxSteer: 0.5,
    wheelRadius: 0.3,
    nitroDuration: 2000
};

io.on('connection', (socket) => {
    console.log('🎮 YENİ BAĞLANTI:', socket.id, 'IP:', socket.handshake.address);
    
    // Hemen bağlantıyı onayla
    socket.emit('server-ready', {
        id: socket.id,
        serverTime: Date.now(),
        physics: GAME_PHYSICS,
        maxPlayers: PLAYER_LIMIT,
        laps: LAPS
    });

    // ========== ODA İŞLEMLERİ ==========
    
    // Oda oluştur
    socket.on('create-room', (playerName) => {
        const roomCode = generateRoomCode();
        
        rooms.set(roomCode, {
            players: new Map(),
            gameState: 'waiting',
            host: socket.id,
            createdAt: Date.now(),
            settings: {
                laps: LAPS,
                physics: GAME_PHYSICS
            }
        });
        
        const room = rooms.get(roomCode);
        
        // Oyuncuyu ekle
        room.players.set(socket.id, {
            id: socket.id,
            name: playerName || 'Sürücü',
            color: Math.floor(Math.random() * 0xFFFFFF),
            position: [0, 0.5, 0],
            rotation: [0, 0, 0, 1],
            lap: 0,
            progress: 0,
            checkpoints: new Set(),
            finished: false,
            finishedTime: null,
            nitroCount: 3,
            isNitroActive: false,
            nitroEndTime: 0,
            lastNitroTime: 0,
            input: {
                forward: false, backward: false,
                left: false, right: false,
                brake: false, nitro: false
            }
        });
        
        socket.join(roomCode);
        socket.data.roomCode = roomCode;
        socket.data.playerId = socket.id;
        
        const playerData = room.players.get(socket.id);
        
        socket.emit('room-created', {
            roomCode,
            playerId: socket.id,
            playerName: playerData.name,
            color: playerData.color,
            isHost: true,
            physics: GAME_PHYSICS
        });
        
        console.log(`🏠 ODA OLUŞTURULDU: ${roomCode} - Host: ${playerData.name}`);
    });

    // Odaya katıl
    socket.on('join-room', (roomCode, playerName) => {
        const room = rooms.get(roomCode);
        
        if (!room) {
            socket.emit('error', 'Oda bulunamadı!');
            return;
        }
        
        if (room.players.size >= PLAYER_LIMIT) {
            socket.emit('error', `Oda dolu! (Max ${PLAYER_LIMIT} kişi)`);
            return;
        }
        
        if (room.gameState !== 'waiting') {
            socket.emit('error', 'Yarış başladı, katılamazsın!');
            return;
        }
        
        socket.join(roomCode);
        socket.data.roomCode = roomCode;
        socket.data.playerId = socket.id;
        
        // Yeni oyuncu ekle
        room.players.set(socket.id, {
            id: socket.id,
            name: playerName || `Sürücü ${room.players.size + 1}`,
            color: Math.floor(Math.random() * 0xFFFFFF),
            position: [0, 0.5, room.players.size * 2],
            rotation: [0, 0, 0, 1],
            lap: 0,
            progress: 0,
            checkpoints: new Set(),
            finished: false,
            finishedTime: null,
            nitroCount: 3,
            isNitroActive: false,
            nitroEndTime: 0,
            lastNitroTime: 0,
            input: {
                forward: false, backward: false,
                left: false, right: false,
                brake: false, nitro: false
            }
        });
        
        const playerData = room.players.get(socket.id);
        const playersArray = Array.from(room.players.values()).map(p => ({
            id: p.id,
            name: p.name,
            color: p.color,
            isHost: p.id === room.host
        }));
        
        // Yeni oyuncuya bilgi gönder
        socket.emit('joined-room', {
            roomCode,
            playerId: socket.id,
            playerName: playerData.name,
            color: playerData.color,
            players: playersArray,
            isHost: false,
            physics: GAME_PHYSICS
        });
        
        // Diğer oyunculara yeni oyuncuyu bildir
        socket.to(roomCode).emit('player-joined', {
            id: socket.id,
            name: playerData.name,
            color: playerData.color,
            isHost: false
        });
        
        // Tüm odaya güncelleme gönder
        io.to(roomCode).emit('room-update', {
            playerCount: room.players.size,
            players: playersArray,
            roomCode
        });
        
        console.log(`🚗 ${playerData.name} katıldı: ${roomCode} (${room.players.size}/${PLAYER_LIMIT})`);
    });

    // ========== OYUN KONTROLLERİ ==========
    
    // Yarışı başlat (HERKES başlatabilir)
    socket.on('start-race', () => {
        const roomCode = socket.data.roomCode;
        const room = rooms.get(roomCode);
        
        if (!room || room.players.size < 1) return;
        
        room.gameState = 'countdown';
        
        // Tüm oyuncuları resetle
        let index = 0;
        for (const player of room.players.values()) {
            player.position = [0, 0.5, index * 3];
            player.rotation = [0, 0, 0, 1];
            player.lap = 0;
            player.progress = 0;
            player.checkpoints.clear();
            player.finished = false;
            player.finishedTime = null;
            player.nitroCount = 3;
            player.isNitroActive = false;
            player.nitroEndTime = 0;
            index++;
        }
        
        // Countdown (5...4...3...2...1...GO!)
        let countdown = 5;
        const countdownInterval = setInterval(() => {
            io.to(roomCode).emit('countdown', countdown);
            countdown--;
            
            if (countdown === 0) {
                clearInterval(countdownInterval);
                io.to(roomCode).emit('countdown', 'GO!');
                room.gameState = 'racing';
                room.startTime = Date.now();
                
                setTimeout(() => {
                    io.to(roomCode).emit('race-started', {
                        startTime: room.startTime,
                        laps: LAPS
                    });
                }, 1000);
            }
        }, 1000);
        
        io.to(roomCode).emit('race-starting');
        console.log(`🏁 Yarış başlatıldı: ${roomCode}`);
    });

    // Oyuncu girişleri (WASD, nitro, vs.)
    socket.on('player-input', (inputData) => {
        const roomCode = socket.data.roomCode;
        const room = rooms.get(roomCode);
        
        if (!room || room.gameState !== 'racing') return;
        
        const player = room.players.get(socket.id);
        if (!player) return;
        
        // Nitro kontrolü (anti-spam)
        if (inputData.nitro && !player.isNitroActive && player.nitroCount > 0) {
            const now = Date.now();
            if (now - player.lastNitroTime < 3000) {
                return; // 3 saniye bekle
            }
            
            player.isNitroActive = true;
            player.nitroCount--;
            player.nitroEndTime = now + GAME_PHYSICS.nitroDuration;
            player.lastNitroTime = now;
            
            io.to(roomCode).emit('nitro-used', {
                playerId: socket.id,
                playerName: player.name,
                nitroCount: player.nitroCount
            });
        }
        
        player.input = inputData;
        
        // Nitro süresi dolunca kapat
        if (player.isNitroActive && Date.now() > player.nitroEndTime) {
            player.isNitroActive = false;
        }
    });

    // Pozisyon güncelleme
    socket.on('update-position', (data) => {
        const roomCode = socket.data.roomCode;
        const room = rooms.get(roomCode);
        
        if (!room || room.gameState !== 'racing') return;
        
        const player = room.players.get(socket.id);
        if (!player || player.finished) return;
        
        // Hız hack kontrolü
        const velocity = data.velocity || [0, 0, 0];
        const speed = Math.sqrt(velocity[0]**2 + velocity[1]**2 + velocity[2]**2) * 3.6;
        const maxAllowedSpeed = GAME_PHYSICS.maxSpeed * (player.isNitroActive ? 1.8 : 1.2);
        
        if (speed > maxAllowedSpeed) {
            socket.emit('cheat-warning', 'Hile tespit edildi! Hız sınırlandı.');
            data.velocity = [0, 0, 0];
        }
        
        // Verileri güncelle
        player.position = data.position || player.position;
        player.rotation = data.rotation || player.rotation;
        player.lap = data.lap || player.lap;
        player.progress = data.progress || player.progress;
        
        // Checkpoint kaydet
        if (data.checkpoint !== undefined) {
            player.checkpoints.add(data.checkpoint);
        }
        
        // Tur tamamlama kontrolü
        if (player.lap >= LAPS && !player.finished) {
            player.finished = true;
            player.finishedTime = Date.now() - room.startTime;
            
            // Bitirenleri sırala
            const finishedPlayers = Array.from(room.players.values())
                .filter(p => p.finished)
                .sort((a, b) => a.finishedTime - b.finishedTime);
            
            const position = finishedPlayers.findIndex(p => p.id === socket.id) + 1;
            
            io.to(roomCode).emit('player-finished', {
                playerId: socket.id,
                playerName: player.name,
                time: player.finishedTime,
                position: position,
                lapTime: player.finishedTime / LAPS,
                totalPlayers: room.players.size
            });
            
            console.log(`🏁 ${player.name} yarışı bitirdi: ${position}. (${(player.finishedTime/1000).toFixed(2)}s)`);
        }
        
        // Diğer oyunculara pozisyon gönder
        socket.to(roomCode).emit('player-update', {
            playerId: socket.id,
            position: player.position,
            rotation: player.rotation,
            lap: player.lap,
            progress: player.progress,
            isNitroActive: player.isNitroActive,
            nitroCount: player.nitroCount
        });
        
        // Leaderboard güncelle
        updateLeaderboard(roomCode);
    });

    // ========== CHAT ve DİĞER ==========
    
    // Chat mesajı
    socket.on('chat-message', (message) => {
        const roomCode = socket.data.roomCode;
        const room = rooms.get(roomCode);
        
        if (!room || !message || typeof message !== 'string') return;
        
        const player = room.players.get(socket.id);
        if (!player) return;
        
        // Mesaj sınırı
        const cleanMessage = message.trim().substring(0, 100);
        
        io.to(roomCode).emit('chat-message', {
            playerId: socket.id,
            playerName: player.name,
            message: cleanMessage,
            timestamp: Date.now(),
            color: player.color
        });
    });

    // Ping-pong
    socket.on('ping', (callback) => {
        if (typeof callback === 'function') {
            callback(Date.now());
        }
    });

    // Bağlantı kesilince
    socket.on('disconnect', (reason) => {
        console.log('❌ BAĞLANTI KESİLDİ:', socket.id, 'Sebep:', reason);
        
        const roomCode = socket.data.roomCode;
        if (!roomCode) return;
        
        const room = rooms.get(roomCode);
        if (!room) return;
        
        const player = room.players.get(socket.id);
        if (!player) return;
        
        // Oyuncuyu çıkar
        room.players.delete(socket.id);
        
        if (room.players.size === 0) {
            // Oda boşsa sil
            rooms.delete(roomCode);
            console.log(`🗑️ Oda silindi: ${roomCode}`);
        } else {
            // Yeni host seç (eski host gittiyse)
            if (room.host === socket.id) {
                const newHost = Array.from(room.players.values())[0];
                room.host = newHost.id;
                io.to(roomCode).emit('new-host', { hostId: newHost.id, hostName: newHost.name });
            }
            
            // Kalan oyunculara bildir
            const remainingPlayers = Array.from(room.players.values()).map(p => ({
                id: p.id,
                name: p.name,
                color: p.color
            }));
            
            io.to(roomCode).emit('player-left', {
                playerId: socket.id,
                playerName: player.name,
                players: remainingPlayers,
                newHost: room.host
            });
            
            io.to(roomCode).emit('room-update', {
                playerCount: room.players.size,
                players: remainingPlayers,
                roomCode
            });
            
            console.log(`👋 ${player.name} ayrıldı: ${roomCode} (${room.players.size}/${PLAYER_LIMIT})`);
        }
    });
});

// Leaderboard güncelleme fonksiyonu
function updateLeaderboard(roomCode) {
    const room = rooms.get(roomCode);
    if (!room) return;
    
    const playersArray = Array.from(room.players.values())
        .map(p => ({
            id: p.id,
            name: p.name,
            lap: p.lap,
            progress: p.progress,
            finished: p.finished,
            finishedTime: p.finishedTime,
            isNitroActive: p.isNitroActive,
            nitroCount: p.nitroCount
        }))
        .sort((a, b) => {
            if (a.finished && b.finished) return a.finishedTime - b.finishedTime;
            if (a.finished) return -1;
            if (b.finished) return 1;
            if (a.lap !== b.lap) return b.lap - a.lap;
            return b.progress - a.progress;
        });
    
    io.to(roomCode).emit('leaderboard-update', playersArray);
}

// Boş odaları temizleme (her 5 dakikada bir)
setInterval(() => {
    const now = Date.now();
    let cleaned = 0;
    
    for (const [roomCode, room] of rooms.entries()) {
        if (room.players.size === 0 && now - room.createdAt > 5 * 60 * 1000) {
            rooms.delete(roomCode);
            cleaned++;
        }
    }
    
    if (cleaned > 0) {
        console.log(`🧹 ${cleaned} boş oda temizlendi`);
    }
}, 5 * 60 * 1000);

// ==================== HTTP ENDPOINTS ====================

// Health check
app.get('/health', (req, res) => {
    res.json({
        status: 'online',
        service: 'KralYarış Socket Server',
        version: '2.0',
        rooms: rooms.size,
        totalPlayers: Array.from(rooms.values()).reduce((sum, room) => sum + room.players.size, 0),
        uptime: process.uptime(),
        timestamp: Date.now(),
        node: process.version
    });
});

// Oda listesi (sadece info)
app.get('/rooms', (req, res) => {
    const roomsInfo = Array.from(rooms.entries()).map(([code, room]) => ({
        code,
        playerCount: room.players.size,
        gameState: room.gameState,
        createdAt: room.createdAt,
        players: Array.from(room.players.values()).map(p => p.name)
    }));
    
    res.json({
        rooms: roomsInfo,
        total: rooms.size
    });
});

// Ana sayfa
app.get('/', (req, res) => {
    res.json({
        name: '🏁 KRAL YARIŞ - Online Socket Server',
        version: '2.0',
        status: 'running',
        endpoints: {
            health: '/health',
            rooms: '/rooms',
            websocket: 'wss://' + req.get('host') + '/socket.io/'
        },
        game: {
            maxPlayers: PLAYER_LIMIT,
            laps: LAPS,
            features: ['nitro', 'physics', 'chat', 'leaderboard', 'anti-cheat']
        },
        message: 'Netlify client ile kullanın: index.html + assets/'
    });
});

// 404 handler
app.use((req, res) => {
    res.status(404).json({ error: 'Endpoint not found', path: req.path });
});

// Hata yakalama
app.use((err, req, res, next) => {
    console.error('Server error:', err);
    res.status(500).json({ error: 'Internal server error', message: err.message });
});

// ==================== SERVER BAŞLATMA ====================

const PORT = process.env.PORT || 10000;
server.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Server ${PORT} portunda çalışıyor`);
    console.log(`🌐 HTTP: https://sakasuka.onrender.com`);
    console.log(`📡 WebSocket: wss://sakasuka.onrender.com/socket.io/`);
    console.log(`🏁 Oyun: Max ${PLAYER_LIMIT} kişi, ${LAPS} tur`);
    console.log(`🕐 Saat: ${new Date().toLocaleString('tr-TR')}`);
});