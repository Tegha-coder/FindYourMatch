const express = require('express');
const compression = require('compression');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { Server } = require('socket.io');

// Load .env from the project root (zero-dependency). Values already present in
// process.env (e.g. set by Render or the shell) always take precedence.
(function loadDotEnv() {
    try {
        const envPath = require('path').join(__dirname, '.env');
        if (!fs.existsSync(envPath)) return;
        const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
        for (const raw of lines) {
            const line = raw.trim();
            if (!line || line.startsWith('#')) continue;
            const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
            if (!match) continue;
            const key = match[1];
            let val = match[2].trim();
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
                val = val.slice(1, -1);
            } else {
                const hashIdx = val.indexOf(' #');
                if (hashIdx > -1) val = val.slice(0, hashIdx).trim();
            }
            if (process.env[key] === undefined) process.env[key] = val;
        }
    } catch (err) {
        console.warn('Could not load .env:', err.message);
    }
})();

// Emails are matched case-insensitively and without stray whitespace so an
// admin edit like "User@Gmail.com " can still log in as "user@gmail.com".
function normalizeEmail(value) {
    return String(value == null ? '' : value).trim().toLowerCase();
}

// Trim accidental leading/trailing spaces from passwords consistently on every
// path (sign-up, login, admin edit, password reset) so a stray mobile-keyboard
// space can never make the visible password fail to log in.
function normalizePassword(value) {
    return String(value == null ? '' : value).trim();
}

const DOB_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// Compute exact age from date of birth; returns null for invalid calendar dates.
function calculateAgeFromDob(year, month, day) {
    const y = parseInt(year, 10);
    const m = parseInt(month, 10);
    const d = parseInt(day, 10);
    if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    const dob = new Date(y, m - 1, d);
    if (dob.getFullYear() !== y || dob.getMonth() !== m - 1 || dob.getDate() !== d) return null;
    const now = new Date();
    let age = now.getFullYear() - y;
    if (now.getMonth() < m - 1 || (now.getMonth() === m - 1 && now.getDate() < d)) age -= 1;
    return age;
}

// Account data is persisted to disk so admin edits, new sign-ups and password
// resets survive server restarts/redeploys.
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOADS_DIR = process.env.UPLOADS_DIR || path.join(__dirname, 'uploads');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const ASSIGNMENTS_FILE = require('path').join(DATA_DIR, 'assignments.json');
const CRYPTO_PAYMENTS_FILE = require('path').join(DATA_DIR, 'crypto-payments.json');
const BANK_TRANSFERS_FILE = require('path').join(DATA_DIR, 'bank-transfers.json');
const FAVORITES_FILE = require('path').join(DATA_DIR, 'favorites.json');
const NOTIFICATIONS_FILE = require('path').join(DATA_DIR, 'notifications.json');
const ALBUMS_FILE = require('path').join(DATA_DIR, 'albums.json');
const MESSAGES_FILE = require('path').join(DATA_DIR, 'messages.json');
const REPORTS_FILE = require('path').join(DATA_DIR, 'reports.json');
const TRANSACTIONS_FILE = require('path').join(DATA_DIR, 'transactions.json');
const CENSORSHIP_FILE = require('path').join(DATA_DIR, 'censorship-logs.json');
const REFERRAL_LINKS_FILE = require('path').join(DATA_DIR, 'referral-links.json');
const BLOCKED_ATTEMPTS_FILE = require('path').join(DATA_DIR, 'blocked-attempts.json');
const CHAT_INVITES_FILE = require('path').join(DATA_DIR, 'chat-invites.json');

const app = express();
app.use(compression());
// Behind Render's (or any) reverse proxy: honour x-forwarded-proto/host so
// req.protocol and generated URLs (email links) are correct on the live HTTPS host.
app.set('trust proxy', true);
const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

// Create uploads/sounds directories if they do not exist.
const PUBLIC_DIR = path.join(__dirname, 'public');
const SOUNDS_DIR = path.join(PUBLIC_DIR, 'sounds');
if (!fs.existsSync(PUBLIC_DIR)) {
    fs.mkdirSync(PUBLIC_DIR, { recursive: true });
}
if (!fs.existsSync(SOUNDS_DIR)) {
    fs.mkdirSync(SOUNDS_DIR, { recursive: true });
}
if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

const soundFileName = 'message-notification.wav';
const soundPath = path.join(SOUNDS_DIR, soundFileName);

function generateNotificationWav() {
    const sampleRate = 22050;
    const durationSeconds = 0.55;
    const totalSamples = Math.floor(sampleRate * durationSeconds);
    const buffer = Buffer.alloc(44 + totalSamples * 2);

    // RIFF header
    buffer.write('RIFF', 0, 'ascii');
    buffer.writeUInt32LE(36 + totalSamples * 2, 4);
    buffer.write('WAVE', 8, 'ascii');
    buffer.write('fmt ', 12, 'ascii');
    buffer.writeUInt32LE(16, 16);
    buffer.writeUInt16LE(1, 20);
    buffer.writeUInt16LE(1, 22);
    buffer.writeUInt32LE(sampleRate, 24);
    buffer.writeUInt32LE(sampleRate * 2, 28);
    buffer.writeUInt16LE(2, 32);
    buffer.writeUInt16LE(16, 34);
    buffer.write('data', 36, 'ascii');
    buffer.writeUInt32LE(totalSamples * 2, 40);

    for (let i = 0; i < totalSamples; i++) {
        const t = i / sampleRate;
        const tone = Math.sin(2 * Math.PI * 880 * t) * 0.55 + Math.sin(2 * Math.PI * 660 * t) * 0.25;
        const envelope = Math.min(1, t * 4) * Math.max(0, 1 - (t / durationSeconds));
        const sample = Math.max(-1, Math.min(1, tone * envelope));
        const intSample = Math.round(sample * 32767);
        buffer.writeInt16LE(intSample, 44 + i * 2);
    }

    return buffer;
}

if (!fs.existsSync(soundPath)) {
    fs.writeFileSync(soundPath, generateNotificationWav());
    console.log(`✅ Created notification sound: ${soundPath}`);
}

// Store connected sockets
const connectedUsers = new Map(); // userId -> socket.id
const typingUsers = new Map(); // userId -> { partnerId, timeout }

const PORT = process.env.PORT || 8080;

// First-run seeding. Demo profiles and the default admin are created unless
// explicitly disabled with SEED_DEMO_DATA=0. Admin email/password can be
// overridden with ADMIN_EMAIL/ADMIN_PASSWORD; defaults match the demo accounts
// (admin@site.com / admin123).
const SEED_DEMO_DATA = process.env.SEED_DEMO_DATA !== undefined
    ? !['0', 'false', 'off', 'no'].includes(String(process.env.SEED_DEMO_DATA).trim().toLowerCase())
    : true;
const ADMIN_EMAIL = normalizeEmail(process.env.ADMIN_EMAIL || 'admin@site.com');
const SEEDED_ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD || '').trim() || 'admin123';

// ==========================================
// CONFIGURATION
// ==========================================
const CONFIG = {
    TRIAL_DAYS: 7,
    COINS_PER_MESSAGE: 1,
    GIFT_CARD_MINIMUM: 5,
    COINS_PER_PURCHASE: 50,
    COIN_PRICE: 0.10,
    MAX_PROFILE_PHOTOS: 5,
    MALE_FREE_PHOTOS_PER_DAY: 2,
    MALE_PHOTO_SEND_COST: 10,
    MALE_FREE_PROFILE_VIEWS_PER_DAY: 5,
    MALE_PROFILE_VIEW_COST: 20,
    MALE_FREE_MESSAGES_PER_DAY: 10
};

const COIN_PRICE = 0.10;
const MIN_PURCHASE_USD = 5;
const MIN_COINS = Math.ceil(MIN_PURCHASE_USD / COIN_PRICE);

// US Bank Transfer (ACH / Wire) receiving details shown at checkout.
const BANK_TRANSFER_DETAILS = {
    accountName: 'KENNY EKPEBUKE HOPE',
    bankName: 'Lead Bank',
    accountNumber: '215655206487',
    routingNumber: '101019644',
    accountType: 'Personal Checking',
    bankAddress: '9450 Southwest Gemini Drive, Beaverton, OR, 97008, USA'
};

const NOWPAYMENTS_INVOICE_URL = 'https://api.nowpayments.io/v1/invoice';

// Read a single key from the local .env file on demand. This guarantees the
// NOWPayments keys are picked up even if the server was started before .env was
// edited or if a hosting shell exported the variable as an empty/placeholder
// string.
function readDotEnvValue(key) {
    try {
        const envPath = path.join(__dirname, '.env');
        if (!fs.existsSync(envPath)) return '';
        const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
        for (const raw of lines) {
            const line = raw.trim();
            if (!line || line.startsWith('#')) continue;
            const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
            if (!match || match[1] !== key) continue;
            let val = match[2].trim();
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
                val = val.slice(1, -1);
            } else {
                const hashIdx = val.indexOf(' #');
                if (hashIdx > -1) val = val.slice(0, hashIdx).trim();
            }
            return val.trim();
        }
    } catch (err) {
        console.warn('Could not read .env for ' + key + ':', err.message);
    }
    return '';
}

function getNowPaymentsApiKey() {
    const placeholders = ['YOUR_NOWPAYMENTS_API_KEY', 'YOUR_API_KEY', 'CHANGE_ME'];
    let key = String(process.env.NOWPAYMENTS_API_KEY || '').trim();
    if (!key || placeholders.includes(key)) {
        key = readDotEnvValue('NOWPAYMENTS_API_KEY');
        if (key && !placeholders.includes(key)) process.env.NOWPAYMENTS_API_KEY = key;
    }
    return key && !placeholders.includes(key) ? key : '';
}

// Google Sign-In is enabled only when a GOOGLE_CLIENT_ID env var is present.
// (Google Identity Services / OAuth client ID from Google Cloud Console.)
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const SUPPORT_EMAIL = process.env.SUPPORT_EMAIL || 'findyourmatch6187@gmail.com';

// ==========================================
// PHONE NUMBER DETECTION & CENSORSHIP
// ==========================================
function detectContactInfo(text) {
    const patterns = [
        /\+\d{1,4}[\s\-]?\d{1,4}[\s\-]?\d{1,4}[\s\-]?\d{1,4}[\s\-]?\d{0,4}/g,
        /\(?\d{3}\)?[\s\-\.]?\d{3}[\s\-\.]?\d{4}/g,
        /whatsapp[:\s]?\+?\d{7,15}/gi,
        /wa\.me\/\d+/gi,
        /t\.me\/\w+/gi,
        /telegram[:\s]?\w+/gi,
        /[\w\.-]+@[\w\.-]+\.\w+/g,
        /@[\w\.]+/g,
        /(?:call|phone|contact|reach|text|whatsapp|telegram)[\s:]*\+?\d[\d\s\-\(\)]{7,}/gi,
        /\b\d{7,}\b/g
    ];
    
    let detected = [];
    let censoredText = text;
    
    patterns.forEach(pattern => {
        const matches = text.match(pattern);
        if (matches) {
            matches.forEach(match => {
                if (!detected.find(d => d.original === match)) {
                    detected.push({
                        original: match,
                        type: getContactType(match)
                    });
                    censoredText = censoredText.replace(match, '*'.repeat(match.length));
                }
            });
        }
    });
    
    return {
        hasContact: detected.length > 0,
        detected: detected,
        censoredText: censoredText,
        originalText: text
    };
}

function getContactType(text) {
    text = text.toLowerCase();
    if (text.includes('whatsapp') || text.includes('wa.me')) return 'WhatsApp';
    if (text.includes('telegram') || text.includes('t.me')) return 'Telegram';
    if (text.includes('@') && text.includes('.')) return 'Email';
    if (text.startsWith('@')) return 'Social Media';
    if (text.includes('+')) return 'International Phone';
    return 'Phone Number';
}

// ==========================================
// DATABASE
// ==========================================
const users = [];
const transactions = [];
const bankTransfers = []; // US Bank Transfer (ACH / Wire) payment proofs
const cryptoPayments = []; // NOWPayments crypto invoices / confirmations
const messages = [];
const favorites = [];
const reports = [];
const notifications = [];
const censorshipLogs = [];
const photoSendLogs = [];
const profileViewLogs = [];
const messageSendLogs = [];
const adminAssignments = []; // Admin assigns males to females
const albums = []; // Admin-managed album photos for female users
const chatAlbums = []; // Chat album photos female can send in chat
const referralLinks = []; // Admin-generated referral links / promoters
const blockedAttempts = []; // Blocked male sign-up attempts (fraud logs)
const chatInvites = []; // Recurring chat invite templates managed by admin
const CHAT_INVITE_DEFAULT_INTERVAL_MINUTES = 15; // Follow up after 15 minutes without a reply
const CHAT_INVITE_REPLY_WINDOW_MS = CHAT_INVITE_DEFAULT_INTERVAL_MINUTES * 60 * 1000;
const userSessions = new Map(); // Track active sessions
let userIdCounter = 1;
let notificationIdCounter = 1;
let albumIdCounter = 1;
let referralLinkIdCounter = 1;
let blockedAttemptIdCounter = 1;
let chatInviteIdCounter = 1;

function createChatAlbumEntry(femaleId, photoFile, uploadedBy) {
    return {
        id: chatAlbums.length + 1,
        femaleId: femaleId,
        photoFile: photoFile,
        uploadedBy: uploadedBy,
        uploadedAt: new Date()
    };
}

// Generate unique 6-digit ID based on gender
function generateUserId(gender) {
    const prefix = gender === 'female' ? '1' : '2'; // 1xxxxx for females, 2xxxxx for males
    let id;
    do {
        const random = Math.floor(Math.random() * 99999).toString().padStart(5, '0');
        id = parseInt(prefix + random);
    } while (users.find(u => u.id === id));
    return id;
}

function createUser(data) {
    const gender = data.gender || 'male';
    const userId = data.id || generateUserId(gender);
    
    const user = {
        id: userId,
        displayId: userId.toString(), // 6-digit display ID
        email: '',
        password: '',
        showPassword: '',
        name: '',
        age: 18,
        dob_year: null,
        dob_month: null,
        dob_day: null,
        gender: '',
        role: 'user',
        coins: 0,
        trialDays: CONFIG.TRIAL_DAYS,
        trialStart: null,
        isTrialActive: false,
        isBlocked: false,
        profileActive: true,
        canUploadChatPhotos: false,
        isVerified: false,
        isOnline: false,
        lastActive: new Date(),
        emailVerified: false,
        emailVerifyToken: null,
        emailVerifyExpires: null,
        emailOtpHash: null,
        emailOtpExpires: null,
        emailOtpLastSentAt: 0,
        emailOtpAttempts: 0,
        resetOtpHash: null,
        resetOtpExpires: null,
        resetOtpLastSentAt: 0,
        resetOtpAttempts: 0,
        phone: '',
        phoneCountryCode: '',
        phoneE164: '',
        phoneVerified: true,
        phoneOtpHash: null,
        phoneOtpExpires: null,
        phoneOtpLastSentAt: 0,
        phoneOtpAttempts: 0,
        referred_by_link_id: null,
        referred_by_name: null,
        signup_ip: null,
        detected_country: null,
        device_id: null,
        signup_timezone: null,
        gps_lat: null,
        gps_lng: null,
        invitesPaused: false,
        passwordResetToken: null,
        passwordResetExpires: null,
        authProvider: 'password',
        bio: '',
        photo: null,
        photos: [],
        location: '',
        country: '',
        interests: '',
        lookingFor: 'Dating',
        occupation: '',
        createdAt: new Date(),
        profileViews: 0,
        totalMessagesReceived: 0,
        ...data
    };
    user.email = normalizeEmail(user.email);
    return user;
}

// A profile is visible/enabled unless it has explicitly been switched off.
function isProfileActive(user) {
    return !!user && user.profileActive !== false;
}

// An admin assignment (female <-> male match) is on unless switched off.
function isAssignmentActive(assignment) {
    return !!assignment && assignment.active !== false;
}

// Device photo uploads in chat are off for female users unless the admin turns
// the button on for that specific girl. Admin-managed album photos are always
// available to her in chat.
function isChatDeviceUploadAllowed(user) {
    return !!user && user.gender === 'female' && user.canUploadChatPhotos === true;
}

function getFemaleAlbumPhotos(femaleId) {
    return albums.filter(album => album.femaleId === femaleId);
}

function wantsJsonResponse(req) {
    return req.headers['x-requested-with'] === 'fetch' || (req.headers.accept || '').includes('application/json');
}

// Only allow same-site relative redirect targets (prevents open redirects).
function safeLocalRedirect(value, fallback = '/') {
    if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return fallback;
    return value;
}

// Create Admin with 6-digit ID
users.push(createUser({
    id: 100001, // Admin gets 100001
    email: ADMIN_EMAIL,
    password: bcrypt.hashSync(SEEDED_ADMIN_PASSWORD, 10),
    showPassword: SEEDED_ADMIN_PASSWORD,
    name: String(process.env.ADMIN_NAME || 'Administrator').trim() || 'Administrator',
    age: 30,
    gender: 'male',
    role: 'admin',
    emailVerified: true, // admin accounts skip the email OTP step
    coins: 999999,
    isVerified: true,
    bio: 'Site Administrator',
    location: 'Global HQ',
    occupation: 'Site Admin',
    photos: []
}));

// Sample Females (IDs starting with 1) — realistic demo profiles with placeholder portraits
const sampleFemales = [
    {
        id: 100002, name: 'Sarah Johnson', age: 24, email: 'sarah@site.com', password: 'password123',
        location: 'New York', country: 'USA', occupation: 'Marketing Manager', lookingFor: 'Serious Relationship',
        bio: "Weekend gallery hopper, oat-milk latte enthusiast, and the friend who always plans the trip. I laugh easily and love a good long dinner.",
        interests: 'Travel, Photography, Yoga, Brunch', isVerified: true,
        photo: '/placeholders/w-44.jpg',
        prompts: [
            { q: 'A perfect Sunday looks like', a: 'A long walk in Central Park, then finding the best dumplings nearby.' },
            { q: 'My love language is', a: 'Thoughtful little surprises and really good playlists.' }
        ]
    },
    {
        id: 100003, name: 'Maria Garcia', age: 27, email: 'maria@site.com', password: 'password123',
        location: 'Los Angeles', country: 'USA', occupation: 'Dance Instructor', lookingFor: 'Dating',
        bio: "Dancer by day, sunset chaser by night. I love art galleries, street tacos, and people who can laugh at themselves.",
        interests: 'Dance, Art, Beach, Sunsets', isVerified: true,
        photo: '/placeholders/w-65.jpg',
        prompts: [
            { q: 'I’m looking for someone who', a: 'Will try a salsa class with me and not take it too seriously.' },
            { q: 'The way to win me over is', a: 'Surprise me with a picnic and a terrible pun.' }
        ]
    },
    {
        id: 100004, name: 'Emma Wilson', age: 22, email: 'emma@site.com', password: 'password123',
        location: 'London', country: 'UK', occupation: 'Journalist', lookingFor: 'Long-term Relationship',
        bio: "Bookshop browser, tea drinker, and weekend hiker. I write for a living and tell stories for fun — mostly about the odd things I see on the Tube.",
        interests: 'Reading, Writing, Hiking, Tea', isVerified: true,
        photo: '/placeholders/w-47.jpg',
        prompts: [
            { q: 'Two truths and a lie', a: 'I’ve climbed three mountains, I speak French, and I’ve never burnt toast.' },
            { q: 'A life goal of mine', a: 'Write a novel in a little cottage by the sea.' }
        ]
    },
    {
        id: 100005, name: 'Linda Chen', age: 25, email: 'linda@site.com', password: 'password123',
        location: 'Toronto', country: 'Canada', occupation: 'Software Engineer', lookingFor: 'Dating',
        bio: "Engineer who touches grass daily. I’m happiest on a trail with a camera in hand, and I make a pretty great cup of coffee.",
        interests: 'Hiking, Photography, Tech, Coffee', isVerified: false,
        photo: '/placeholders/w-68.jpg',
        prompts: [
            { q: 'My most controversial opinion', a: 'Golden hour is worth waking up early for.' },
            { q: 'Together, we could', a: 'Drive up the coast with no plan and find the best view.' }
        ]
    },
    {
        id: 100006, name: 'Sophie Martin', age: 26, email: 'sophie@site.com', password: 'password123',
        location: 'Sydney', country: 'Australia', occupation: 'Marine Biologist', lookingFor: 'Serious Relationship',
        bio: "Ocean nerd, amateur chef, and early-morning swimmer. I spend my days studying reefs and my evenings hunting down the city’s best pasta.",
        interests: 'Surfing, Beach, Cooking, Dogs', isVerified: true,
        photo: '/placeholders/w-32.jpg',
        prompts: [
            { q: 'I’ll fall for you if', a: 'You’re kind to waiters and brave enough to swim at sunrise.' },
            { q: 'The best day of my life', a: 'Dolphins at dawn, fresh mangoes, and a nap in the sun.' }
        ]
    },
    {
        id: 100007, name: 'Aisha Patel', age: 23, email: 'aisha@site.com', password: 'password123',
        location: 'Mumbai', country: 'India', occupation: 'Doctor', lookingFor: 'Marriage',
        bio: "Family-first and a little bit ambitious. I love cooking for a crowd, old Bollywood films, and planning trips I’ve saved on my phone for months.",
        interests: 'Cooking, Bollywood, Travel, Family', isVerified: true,
        photo: '/placeholders/w-26.jpg',
        prompts: [
            { q: 'I geek out on', a: 'Cooking documentaries and perfecting my biryani recipe.' },
            { q: 'What I appreciate most in a partner', a: 'Honesty, humour, and someone who loves their family.' }
        ]
    },
    {
        id: 100008, name: 'Nicole Turner', age: 27, email: 'nicole@site.com', password: 'password123',
        location: 'Miami', country: 'USA', occupation: 'Fitness Coach & Model', lookingFor: 'Dating',
        bio: "Miami-born, sunrise-runner, and always chasing the next beautiful beach. I love a man who can make me laugh and keep up on the dance floor.",
        interests: 'Beach, Fitness, Travel, Dancing', isVerified: true,
        photo: '/placeholders/w-45.jpg',
        prompts: [
            { q: 'A perfect first date', a: 'Sunset on the water, fresh ceviche, and a long walk with no rush.' },
            { q: 'The way to win me over is', a: 'Confidence, good manners, and a little playful banter.' }
        ]
    },
    {
        id: 100009, name: 'Valentina Rossi', age: 28, email: 'valentina@site.com', password: 'password123',
        location: 'Milan', country: 'Italy', occupation: 'Fashion Stylist', lookingFor: 'Serious Relationship',
        bio: "Milanese stylist with a weakness for espresso, art galleries, and late dinners that turn into midnight walks. Effortlessly romantic, always curious.",
        interests: 'Fashion, Art, Espresso, Travel', isVerified: true,
        photo: '/placeholders/w-33.jpg',
        prompts: [
            { q: 'I\u2019m looking for someone who', a: 'Pays attention to the little things and loves exploring new cities.' },
            { q: 'My love language is', a: 'Slow mornings, thoughtful notes, and dressing up just because.' }
        ]
    },
    {
        id: 100010, name: 'Camille Laurent', age: 25, email: 'camille@site.com', password: 'password123',
        location: 'Paris', country: 'France', occupation: 'Photographer', lookingFor: 'Dating',
        bio: "Parisian photographer who sees golden hour everywhere. I collect vintage cameras, bake madeleines on Sundays, and never say no to a road trip.",
        interests: 'Photography, Baking, Cinema, Road Trips', isVerified: true,
        photo: '/placeholders/w-90.jpg',
        prompts: [
            { q: 'Together, we could', a: 'Take a weekend train somewhere new and photograph every stop.' },
            { q: 'A fact about me that surprises people', a: 'I can develop film in my kitchen sink.' }
        ]
    }
];

if (SEED_DEMO_DATA) {
    sampleFemales.forEach(f => {
        users.push(createUser({
            ...f,
            gender: 'female',
            emailVerified: true, // seeded demo accounts can log in immediately
            password: bcrypt.hashSync(f.password, 10),
            showPassword: f.password,
            isOnline: Math.random() > 0.5,
            lastActive: new Date(Date.now() - Math.random() * 86400000),
            photos: []
        }));
    });
}

// Sample Males (IDs starting with 2) — realistic demo profiles with placeholder portraits
const sampleMales = [
    {
        id: 200001, name: 'John Smith', age: 28, email: 'john@site.com', password: 'password123',
        location: 'San Francisco', country: 'USA', occupation: 'Software Engineer', lookingFor: 'Dating',
        bio: "I build things for a living and explore trails for fun. Big on good coffee, bad puns, and weekend road trips with no itinerary.",
        interests: 'Coding, Gaming, Hiking, Coffee', isVerified: true,
        photo: '/placeholders/m-32.jpg',
        prompts: [
            { q: 'A perfect first date', a: 'Street food, a long walk, and a conversation that runs late.' },
            { q: 'I’m looking for', a: 'Someone who’s curious about the world and kind to everyone.' }
        ]
    },
    {
        id: 200002, name: 'Michael Brown', age: 30, email: 'michael@site.com', password: 'password123',
        location: 'Chicago', country: 'USA', occupation: 'Founder', lookingFor: 'Serious Relationship',
        bio: "Started my own company and still make time for the gym and Sunday brunch. I love live music and fiercely competitive board game nights.",
        interests: 'Fitness, Business, Travel, Music', isVerified: true,
        photo: '/placeholders/m-52.jpg',
        prompts: [
            { q: 'My simple pleasures', a: 'Fresh bread, a clear calendar, and a long run by the lake.' },
            { q: 'We’ll get along if', a: 'You can dish out a little friendly trash talk.' }
        ]
    },
    {
        id: 200003, name: 'David Lee', age: 26, email: 'david@site.com', password: 'password123',
        location: 'Seoul', country: 'South Korea', occupation: 'Product Manager', lookingFor: 'Dating',
        bio: "Music, food, and technology are my love languages. I’m the friend who knows the best late-night noodle spot and always has a playlist ready.",
        interests: 'Music, Technology, Food, Night Walks', isVerified: false,
        photo: '/placeholders/m-75.jpg',
        prompts: [
            { q: 'Ask me about', a: 'The concert I’ve been waiting three years to see.' },
            { q: 'Together, we could', a: 'Eat our way through every night market in the city.' }
        ]
    },
    {
        id: 200004, name: 'James Wilson', age: 32, email: 'james@site.com', password: 'password123',
        location: 'Manchester', country: 'UK', occupation: 'Architect', lookingFor: 'Long-term Relationship',
        bio: "Architect, football fan, and amateur pub quiz captain. I love old buildings, long weekends, and a proper cup of tea.",
        interests: 'Football, Architecture, Travel, Beer', isVerified: true,
        photo: '/placeholders/m-22.jpg',
        prompts: [
            { q: 'A fact about me that surprises people', a: 'I can sketch your dream house on a napkin in under two minutes.' },
            { q: 'I’ll fall for you if', a: 'You laugh at my quiz team names.' }
        ]
    },
    {
        id: 200005, name: 'Carlos Rodriguez', age: 29, email: 'carlos@site.com', password: 'password123',
        location: 'Madrid', country: 'Spain', occupation: 'Chef', lookingFor: 'Dating',
        bio: "Chef who actually cooks at home. I’m passionate about food, flamenco, and long lunches that turn into dinner. Let me make you a proper meal.",
        interests: 'Cooking, Flamenco, Art, Markets', isVerified: true,
        photo: '/placeholders/m-11.jpg',
        prompts: [
            { q: 'I’m famous in my family for', a: 'My paella — and for never letting anyone leave hungry.' },
            { q: 'The way to win me over is', a: 'Being curious and willing to try something new.' }
        ]
    },
    {
        id: 200006, name: 'Ahmed Hassan', age: 27, email: 'ahmed@site.com', password: 'password123',
        location: 'Dubai', country: 'UAE', occupation: 'Investment Banker', lookingFor: 'Marriage',
        bio: "Ambitious, grounded, and close to my family. I love desert drives, good books, and quiet mornings before the city wakes up.",
        interests: 'Business, Cars, Travel, Reading', isVerified: true,
        photo: '/placeholders/m-85.jpg',
        prompts: [
            { q: 'My values are', a: 'Family, honesty, and always doing what you said you’d do.' },
            { q: 'A perfect evening', a: 'Good food, better company, and a view of the skyline.' }
        ]
    }
];

if (SEED_DEMO_DATA) {
    sampleMales.forEach(m => {
        users.push(createUser({
            ...m,
            gender: 'male',
            emailVerified: true, // seeded demo accounts can log in immediately
            password: bcrypt.hashSync(m.password, 10),
            showPassword: m.password,
            isOnline: Math.random() > 0.5,
            lastActive: new Date(Date.now() - Math.random() * 86400000),
            isTrialActive: true,
            trialStart: new Date(Date.now() - Math.random() * 5 * 24 * 60 * 60 * 1000),
            trialDays: 7,
            photos: []
        }));
    });
}

function buildDemoFemale(f) {
    return createUser({
        ...f,
        gender: 'female',
        emailVerified: true,
        password: bcrypt.hashSync(f.password, 10),
        showPassword: f.password,
        isOnline: false,
        lastActive: new Date(),
        photos: Array.isArray(f.photos) ? f.photos.slice() : []
    });
}

function buildDemoMale(m) {
    return createUser({
        ...m,
        gender: 'male',
        emailVerified: true,
        password: bcrypt.hashSync(m.password, 10),
        showPassword: m.password,
        isOnline: false,
        lastActive: new Date(),
        isTrialActive: true,
        trialStart: new Date(),
        trialDays: 7,
        photos: []
    });
}

// Adds any missing demo accounts to an existing database. This lets us re-enable
// demo accounts or add new sample profiles without wiping real user data.
function seedMissingDemoAccounts() {
    if (!SEED_DEMO_DATA) return;
    let added = 0;
    let changed = false;
    const syncLocalPlaceholder = (existing, demo) => {
        if (!existing || !demo.photo || !/^\/placeholders\//.test(demo.photo)) return;
        if (!existing.photo || /randomuser\.me/i.test(existing.photo)) {
            existing.photo = demo.photo;
            changed = true;
        }
    };
    sampleFemales.forEach(f => {
        const existing = users.find(u => u.id === f.id || normalizeEmail(u.email) === normalizeEmail(f.email));
        if (!existing) {
            users.push(buildDemoFemale(f));
            added++;
            changed = true;
            return;
        }
        syncLocalPlaceholder(existing, f);
    });
    sampleMales.forEach(m => {
        const existing = users.find(u => u.id === m.id || normalizeEmail(u.email) === normalizeEmail(m.email));
        if (!existing) {
            users.push(buildDemoMale(m));
            added++;
            changed = true;
            return;
        }
        syncLocalPlaceholder(existing, m);
    });
    if (changed) {
        saveUsersNow();
        if (added > 0) console.log('🌱 Added ' + added + ' missing demo account' + (added === 1 ? '' : 's'));
    }
}

// Load previously saved accounts (if any) so sign-ups, admin edits and password
// resets are not lost when the server restarts.
function loadSavedUsers() {
    try {
        if (!fs.existsSync(USERS_FILE)) return;
        const parsed = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
        if (!Array.isArray(parsed) || parsed.length === 0) return;
        const revived = parsed.map(u => Object.assign({}, u, {
            createdAt: u.createdAt ? new Date(u.createdAt) : new Date(),
            lastActive: u.lastActive ? new Date(u.lastActive) : new Date(),
            trialStart: u.trialStart ? new Date(u.trialStart) : null
        }));
        users.length = 0;
        users.push(...revived);
        // Repairs a first-run file created by an earlier build that generated a
        // random admin password and skipped demo seeding in production.
        if (SEED_DEMO_DATA && users.length === 1) {
            const savedAdmin = users[0];
            if (savedAdmin && savedAdmin.role === 'admin' && !savedAdmin.showPassword) {
                savedAdmin.password = bcrypt.hashSync(SEEDED_ADMIN_PASSWORD, 10);
                savedAdmin.showPassword = SEEDED_ADMIN_PASSWORD;
                sampleFemales.forEach(f => {
                    if (users.some(u => u.id === f.id || normalizeEmail(u.email) === normalizeEmail(f.email))) return;
                    users.push(createUser({
                        ...f,
                        gender: 'female',
                        emailVerified: true,
                        password: bcrypt.hashSync(f.password, 10),
                        showPassword: f.password,
                        isOnline: false,
                        lastActive: new Date(),
                        photos: []
                    }));
                });
                sampleMales.forEach(m => {
                    if (users.some(u => u.id === m.id || normalizeEmail(u.email) === normalizeEmail(m.email))) return;
                    users.push(createUser({
                        ...m,
                        gender: 'male',
                        emailVerified: true,
                        password: bcrypt.hashSync(m.password, 10),
                        showPassword: m.password,
                        isOnline: false,
                        lastActive: new Date(),
                        isTrialActive: true,
                        trialStart: new Date(),
                        trialDays: 7,
                        photos: []
                    }));
                });
                saveUsersNow();
            }
        }
        console.log('👥 Loaded ' + users.length + ' saved accounts from ' + USERS_FILE);
    } catch (err) {
        console.warn('⚠️  Could not load saved accounts:', err.message);
    }
}

function loadSavedAssignments() {
    try {
        if (!fs.existsSync(ASSIGNMENTS_FILE)) return;
        const parsed = JSON.parse(fs.readFileSync(ASSIGNMENTS_FILE, 'utf8'));
        if (!Array.isArray(parsed)) return;
        adminAssignments.length = 0;
        adminAssignments.push(...parsed.map(a => Object.assign({}, a, {
            active: a.active !== false,
            assignedAt: a.assignedAt ? new Date(a.assignedAt) : new Date()
        })));
    } catch (err) {
        console.warn('⚠️  Could not load saved assignments:', err.message);
    }
}

function loadSavedBankTransfers() {
    try {
        if (!fs.existsSync(BANK_TRANSFERS_FILE)) return;
        const parsed = JSON.parse(fs.readFileSync(BANK_TRANSFERS_FILE, 'utf8'));
        if (!Array.isArray(parsed)) return;
        bankTransfers.length = 0;
        bankTransfers.push(...parsed.map(t => Object.assign({}, t, {
            createdAt: t.createdAt ? new Date(t.createdAt) : new Date(),
            reviewedAt: t.reviewedAt ? new Date(t.reviewedAt) : null
        })));
    } catch (err) {
        console.warn('⚠️  Could not load saved bank transfers:', err.message);
    }
}

function loadSavedCryptoPayments() {
    try {
        if (!fs.existsSync(CRYPTO_PAYMENTS_FILE)) return;
        const parsed = JSON.parse(fs.readFileSync(CRYPTO_PAYMENTS_FILE, 'utf8'));
        if (!Array.isArray(parsed)) return;
        cryptoPayments.length = 0;
        cryptoPayments.push(...parsed.map(p => Object.assign({}, p, {
            createdAt: p.createdAt ? new Date(p.createdAt) : new Date(),
            creditedAt: p.creditedAt ? new Date(p.creditedAt) : null,
            lastWebhookAt: p.lastWebhookAt ? new Date(p.lastWebhookAt) : null
        })));
    } catch (err) {
        console.warn('⚠️  Could not load saved crypto payments:', err.message);
    }
}

function loadSavedFavorites() {
    try {
        if (!fs.existsSync(FAVORITES_FILE)) return;
        const parsed = JSON.parse(fs.readFileSync(FAVORITES_FILE, 'utf8'));
        if (!Array.isArray(parsed)) return;
        favorites.length = 0;
        favorites.push(...parsed.map(f => Object.assign({}, f, {
            createdAt: f.createdAt ? new Date(f.createdAt) : new Date()
        })));
    } catch (err) {
        console.warn('⚠️  Could not load saved favorites:', err.message);
    }
}

function loadSavedNotifications() {
    try {
        if (!fs.existsSync(NOTIFICATIONS_FILE)) return;
        const parsed = JSON.parse(fs.readFileSync(NOTIFICATIONS_FILE, 'utf8'));
        if (!Array.isArray(parsed)) return;
        notifications.length = 0;
        notifications.push(...parsed.map(n => Object.assign({}, n, {
            createdAt: n.createdAt ? new Date(n.createdAt) : new Date()
        })));
        const maxId = notifications.reduce((max, n) => Math.max(max, Number(n.id) || 0), 0);
        if (maxId >= notificationIdCounter) notificationIdCounter = maxId + 1;
    } catch (err) {
        console.warn('⚠️  Could not load saved notifications:', err.message);
    }
}

function loadSavedAlbums() {
    try {
        if (!fs.existsSync(ALBUMS_FILE)) return;
        const parsed = JSON.parse(fs.readFileSync(ALBUMS_FILE, 'utf8'));
        if (!Array.isArray(parsed)) return;
        albums.length = 0;
        albums.push(...parsed.filter(a => a && a.femaleId && a.photoFile).map(a => Object.assign({}, a, {
            uploadedAt: a.uploadedAt ? new Date(a.uploadedAt) : new Date()
        })));
        const maxId = albums.reduce((max, a) => Math.max(max, Number(a.id) || 0), 0);
        if (maxId >= albumIdCounter) albumIdCounter = maxId + 1;
    } catch (err) {
        console.warn('⚠️  Could not load saved albums:', err.message);
    }
}

function loadSavedMessages() {
    try {
        if (!fs.existsSync(MESSAGES_FILE)) return;
        const parsed = JSON.parse(fs.readFileSync(MESSAGES_FILE, 'utf8'));
        if (!Array.isArray(parsed)) return;
        messages.length = 0;
        messages.push(...parsed.filter(m => m && m.from && m.to && m.time).map(m => Object.assign({}, m, {
            time: new Date(m.time)
        })));
    } catch (err) {
        console.warn('Could not load saved messages:', err.message);
    }
}

function loadSavedReports() {
    try {
        if (!fs.existsSync(REPORTS_FILE)) return;
        const parsed = JSON.parse(fs.readFileSync(REPORTS_FILE, 'utf8'));
        if (!Array.isArray(parsed)) return;
        reports.length = 0;
        reports.push(...parsed.map(r => Object.assign({}, r, {
            createdAt: r.createdAt ? new Date(r.createdAt) : new Date(),
            reviewedAt: r.reviewedAt ? new Date(r.reviewedAt) : null
        })));
    } catch (err) {
        console.warn('Could not load saved reports:', err.message);
    }
}

function loadSavedTransactions() {
    try {
        if (!fs.existsSync(TRANSACTIONS_FILE)) return;
        const parsed = JSON.parse(fs.readFileSync(TRANSACTIONS_FILE, 'utf8'));
        if (!Array.isArray(parsed)) return;
        transactions.length = 0;
        transactions.push(...parsed.map(t => Object.assign({}, t, {
            createdAt: t.createdAt ? new Date(t.createdAt) : new Date(),
            reviewedAt: t.reviewedAt ? new Date(t.reviewedAt) : null
        })));
    } catch (err) {
        console.warn('Could not load saved gift card transactions:', err.message);
    }
}

function loadSavedCensorshipLogs() {
    try {
        if (!fs.existsSync(CENSORSHIP_FILE)) return;
        const parsed = JSON.parse(fs.readFileSync(CENSORSHIP_FILE, 'utf8'));
        if (!Array.isArray(parsed)) return;
        censorshipLogs.length = 0;
        censorshipLogs.push(...parsed.map(c => Object.assign({}, c, {
            timestamp: c.timestamp ? new Date(c.timestamp) : new Date()
        })));
    } catch (err) {
        console.warn('Could not load saved moderation logs:', err.message);
    }
}

function loadSavedReferralLinks() {
    try {
        if (!fs.existsSync(REFERRAL_LINKS_FILE)) return;
        const parsed = JSON.parse(fs.readFileSync(REFERRAL_LINKS_FILE, 'utf8'));
        if (!Array.isArray(parsed)) return;
        referralLinks.length = 0;
        referralLinks.push(...parsed.filter(Boolean).map(link => Object.assign({}, link, {
            id: Number(link.id) || 0,
            promoter_name: String(link.promoter_name || 'Promoter'),
            code: String(link.code || link.slug || '').trim().toUpperCase(),
            slug: String(link.slug || link.code || '').trim().toUpperCase(),
            clicks: Number(link.clicks) || 0,
            signups_count: Number(link.signups_count) || 0,
            is_active: link.is_active !== false,
            created_at: link.created_at ? new Date(link.created_at) : new Date()
        })));
        const maxId = referralLinks.reduce((max, link) => Math.max(max, link.id || 0), 0);
        if (maxId >= referralLinkIdCounter) referralLinkIdCounter = maxId + 1;
    } catch (err) {
        console.warn('Could not load saved referral links:', err.message);
    }
}

function loadSavedBlockedAttempts() {
    try {
        if (!fs.existsSync(BLOCKED_ATTEMPTS_FILE)) return;
        const parsed = JSON.parse(fs.readFileSync(BLOCKED_ATTEMPTS_FILE, 'utf8'));
        if (!Array.isArray(parsed)) return;
        blockedAttempts.length = 0;
        blockedAttempts.push(...parsed.filter(Boolean).map(entry => Object.assign({}, entry, {
            id: Number(entry.id) || 0,
            promoter_name: String(entry.promoter_name || 'Direct / Organic'),
            ip_address: String(entry.ip_address || ''),
            detected_country: String(entry.detected_country || ''),
            timezone: String(entry.timezone || ''),
            is_vpn: entry.is_vpn === true ? true : (entry.is_vpn === false ? false : null),
            reason: String(entry.reason || 'Blocked'),
            created_at: entry.created_at ? new Date(entry.created_at) : new Date()
        })));
        const maxId = blockedAttempts.reduce((max, entry) => Math.max(max, entry.id || 0), 0);
        if (maxId >= blockedAttemptIdCounter) blockedAttemptIdCounter = maxId + 1;
    } catch (err) {
        console.warn('Could not load blocked sign-up attempts:', err.message);
    }
}

function loadSavedChatInvites() {
    try {
        if (!fs.existsSync(CHAT_INVITES_FILE)) {
            seedDefaultChatInvites();
            return;
        }
        const parsed = JSON.parse(fs.readFileSync(CHAT_INVITES_FILE, 'utf8'));
        if (!Array.isArray(parsed)) return;
        chatInvites.length = 0;
        chatInvites.push(...parsed.filter(Boolean).map(invite => {
            const storedMessage = String(invite.message || '');
            const legacyDefault = storedMessage === 'Hi! How is your day going?';
            const female = users.find(u => u.id === Number(invite.femaleId));
            const legacySeed = !invite.createdBy && (invite.autoMessage === true || legacyDefault || !storedMessage);
            return Object.assign({}, invite, {
                id: Number(invite.id) || 0,
                femaleId: Number(invite.femaleId) || 0,
                maleId: invite.maleId ? Number(invite.maleId) : null,
                message: legacyDefault ? makeDefaultInviteMessage(female) : storedMessage,
                autoMessage: invite.autoMessage === true || legacyDefault || !storedMessage,
                intervalMinutes: legacySeed && Number(invite.intervalMinutes) === 60
                    ? CHAT_INVITE_DEFAULT_INTERVAL_MINUTES
                    : Math.max(1, Number(invite.intervalMinutes) || CHAT_INVITE_DEFAULT_INTERVAL_MINUTES),
                active: invite.active !== false,
                createdAt: invite.createdAt ? new Date(invite.createdAt) : new Date(),
                updatedAt: invite.updatedAt ? new Date(invite.updatedAt) : new Date(),
                lastSentAt: invite.lastSentAt ? new Date(invite.lastSentAt) : null,
                nextRunAt: invite.nextRunAt ? new Date(invite.nextRunAt) : new Date(),
                sentCount: Number(invite.sentCount) || 0
            });
        }));
        const maxId = chatInvites.reduce((max, invite) => Math.max(max, invite.id || 0), 0);
        if (maxId >= chatInviteIdCounter) chatInviteIdCounter = maxId + 1;
    } catch (err) {
        console.warn('Could not load saved chat invites:', err.message);
    }
}

// Write JSON atomically (temp file + rename) so a restart or concurrent read
// can never observe a half-written data file.
function writeJsonFileAtomic(file, value) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    try {
        fs.renameSync(tmp, file);
    } catch (err) {
        fs.writeFileSync(file, JSON.stringify(value, null, 2));
        try { fs.unlinkSync(tmp); } catch (e) {}
    }
}

let saveUsersTimer = null;
function saveUsersNow() {
    try {
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
        writeJsonFileAtomic(USERS_FILE, users);
        writeJsonFileAtomic(ASSIGNMENTS_FILE, adminAssignments);
    } catch (err) {
        console.warn('⚠️  Could not save accounts:', err.message);
    }
}

function savePaymentsNow() {
    try {
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
        writeJsonFileAtomic(BANK_TRANSFERS_FILE, bankTransfers);
        writeJsonFileAtomic(CRYPTO_PAYMENTS_FILE, cryptoPayments);
    } catch (err) {
        console.warn('⚠️  Could not save payment records:', err.message);
    }
}
let saveSocialTimer = null;
function saveSocialNow() {
    try {
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
        writeJsonFileAtomic(FAVORITES_FILE, favorites);
        writeJsonFileAtomic(NOTIFICATIONS_FILE, notifications);
    } catch (err) {
        console.warn('⚠️  Could not save favorites/notifications:', err.message);
    }
}
function scheduleSaveSocial() {
    if (saveSocialTimer) return;
    saveSocialTimer = setTimeout(() => {
        saveSocialTimer = null;
        saveSocialNow();
    }, 150);
}
function saveAlbumsNow() {
    try {
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
        writeJsonFileAtomic(ALBUMS_FILE, albums);
    } catch (err) {
        console.warn('⚠️  Could not save albums:', err.message);
    }
}
function saveMessagesNow() {
    try {
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
        writeJsonFileAtomic(MESSAGES_FILE, messages);
    } catch (err) {
        console.warn('Could not save messages:', err.message);
    }
}
function saveReportsNow() {
    try {
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
        writeJsonFileAtomic(REPORTS_FILE, reports);
    } catch (err) {
        console.warn('Could not save reports:', err.message);
    }
}
function saveTransactionsNow() {
    try {
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
        writeJsonFileAtomic(TRANSACTIONS_FILE, transactions);
    } catch (err) {
        console.warn('Could not save gift card transactions:', err.message);
    }
}
function saveCensorshipNow() {
    try {
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
        writeJsonFileAtomic(CENSORSHIP_FILE, censorshipLogs);
    } catch (err) {
        console.warn('Could not save moderation logs:', err.message);
    }
}
function saveReferralLinksNow() {
    try {
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
        writeJsonFileAtomic(REFERRAL_LINKS_FILE, referralLinks);
    } catch (err) {
        console.warn('Could not save referral links:', err.message);
    }
}
function saveBlockedAttemptsNow() {
    try {
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
        writeJsonFileAtomic(BLOCKED_ATTEMPTS_FILE, blockedAttempts);
    } catch (err) {
        console.warn('Could not save blocked sign-up attempts:', err.message);
    }
}
function saveChatInvitesNow() {
    try {
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
        writeJsonFileAtomic(CHAT_INVITES_FILE, chatInvites);
    } catch (err) {
        console.warn('Could not save chat invites:', err.message);
    }
}
function scheduleSaveUsers() {
    if (saveUsersTimer) return;
    saveUsersTimer = setTimeout(() => {
        saveUsersTimer = null;
        saveUsersNow();
    }, 150);
}

// Combinatorial flirty invite pieces: auto-generated invites are freshly
// assembled per recipient, end with a provocative question and land around
// 100 characters. Admin-created custom invites keep their own wording.
const INVITE_OPENERS = [
    'Hey {male},',
    'Hi {male},',
    '{male},',
    'Quick flirty hello, {male}:',
    'Hello {male}, just had to say:',
    'Okay {male}, I cannot lie:',
    'Fine, I will make the first move, {male}:'
];

const INVITE_FLIRTS = [
    'your profile has my full attention',
    'there is something magnetic about you',
    'you look like my kind of trouble',
    'your vibe is dangerously easy to like',
    'I like the way you carry yourself',
    'I keep coming back to your photos',
    'you are making it very hard to scroll past',
    'something about you is seriously tempting',
    'I could get used to your company',
    'you have that rare kind of charm',
    'your smile might actually be a problem for me',
    'you look like someone worth stealing a moment with'
];

const INVITE_QUESTIONS = [
    'What would you do if I showed up at your door tonight?',
    'Would you skip the small talk and plan our first date?',
    'What is the boldest thing you would say to me right now?',
    'Are you as curious about me as I am about you?',
    'If I sent you one daring message, would you answer?',
    'Tell me, what is your most irresistible move?',
    'Would you let me pick where we go on our first date?',
    'How long before you would ask me out?',
    'What is one thing you would never admit on a first date?',
    'Ready to find out if we have real chemistry?',
    'If we were alone tonight, what would you say first?',
    'Do you play hard to get, or do you just dive right in?',
    'Would you kiss me on the first date if I asked?',
    'What is the naughtiest compliment you have ever given?',
    'How fast do you fall for someone who flirts back?',
    'Could you handle me teasing you all evening?',
    'What would you risk just to see where this goes?',
    'Say one word: are you up for a little trouble with me?'
];

function randomBetween(min, max) {
    return min + Math.random() * (max - min);
}

function pickRandom(list) {
    return list[Math.floor(Math.random() * list.length)];
}

function pickRomanticInviteText(male, female, avoidTexts = new Set()) {
    const maleFirst = String((male && male.name) || 'there').split(' ')[0];
    const femaleFirst = String((female && female.name) || '').split(' ')[0];
    const decorate = (s) => s.replace(/\{male\}/g, maleFirst).replace(/\{female\}/g, femaleFirst);

    let fallback = '';
    for (let attempt = 0; attempt < 120; attempt++) {
        const opener = decorate(pickRandom(INVITE_OPENERS));
        const flirt = decorate(pickRandom(INVITE_FLIRTS));
        const question = decorate(pickRandom(INVITE_QUESTIONS));
        const candidate = `${opener} ${flirt}. ${question}`;
        if (!fallback || Math.abs(candidate.length - 100) < Math.abs(fallback.length - 100)) fallback = candidate;
        if (candidate.length >= 85 && candidate.length <= 118 && !avoidTexts.has(candidate)) {
            return candidate;
        }
    }
    return fallback;
}

function makeDefaultInviteMessage(female) {
    // {male} stays as a placeholder in the stored template and is replaced with
    // each recipient's first name when the invite is delivered.
    return pickRomanticInviteText({ name: '{male}' }, female || { name: '' }, new Set());
}

loadSavedUsers();
seedMissingDemoAccounts();
loadSavedAssignments();
loadSavedBankTransfers();
loadSavedCryptoPayments();
loadSavedFavorites();
loadSavedNotifications();
loadSavedAlbums();
loadSavedMessages();
loadSavedReports();
loadSavedTransactions();
loadSavedCensorshipLogs();
loadSavedReferralLinks();
loadSavedBlockedAttempts();
loadSavedChatInvites();
if (SEED_DEMO_DATA) seedDefaultChatInvites();

// ==========================================
// MIDDLEWARE
// ==========================================
app.use(express.urlencoded({ extended: false }));
app.use(express.json());
app.use(express.static(PUBLIC_DIR, { maxAge: '7d', etag: true }));
app.use('/uploads', express.static(UPLOADS_DIR, { maxAge: '1d', etag: true }));
app.use('/sounds', express.static(SOUNDS_DIR, { maxAge: '7d', etag: true }));

// Persist account changes after every mutating request (register, admin edit,
// password reset, profile update, block/delete, etc.).
app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.on('finish', () => {
            saveUsersNow();
            savePaymentsNow();
            saveSocialNow();
            saveAlbumsNow();
            saveMessagesNow();
            saveReportsNow();
            saveTransactionsNow();
            saveCensorshipNow();
            saveReferralLinksNow();
            saveBlockedAttemptsNow();
            saveChatInvitesNow();
        });
    }
    next();
});

// Global incoming-message sound helper, injected into every server-rendered page.
// Plays the existing /sounds/message-notification.wav, unlocks on first user gesture
// (browsers block autoplay), and honours the user's soundEnabled notification preference.
const globalSoundScript = `
<script>
(function () {
  if (window.fymSoundInit) return;
  window.fymSoundInit = true;
  window.fymSoundEnabled = true;
  window.fymSocketConnected = false;
  var audio = new Audio('/sounds/message-notification.wav');
  audio.preload = 'auto';
  audio.volume = 1;
  var unlocked = false;
  var pendingPlay = false;
  var lastPlayedAt = 0;
  var unlockEvents = ['pointerdown', 'touchstart', 'keydown', 'click'];
  function detachUnlock() {
    for (var i = 0; i < unlockEvents.length; i++) document.removeEventListener(unlockEvents[i], unlock, true);
  }
  function attachUnlock() {
    for (var i = 0; i < unlockEvents.length; i++) document.addEventListener(unlockEvents[i], unlock, true);
  }
  function unlock() {
    if (unlocked) {
      if (pendingPlay) {
        pendingPlay = false;
        lastPlayedAt = 0;
        window.fymPlayMessageSound();
      }
      return;
    }
    var v = audio.volume;
    audio.volume = 0;
    try {
      var p = audio.play();
      if (p && p.then) {
        p.then(function () {
          audio.pause();
          audio.currentTime = 0;
          audio.volume = v;
          unlocked = true;
          detachUnlock();
          if (pendingPlay) {
            pendingPlay = false;
            lastPlayedAt = 0;
            window.fymPlayMessageSound();
          }
        }).catch(function () { audio.volume = v; });
      } else {
        audio.pause();
        audio.currentTime = 0;
        audio.volume = v;
        unlocked = true;
        detachUnlock();
        if (pendingPlay) {
          pendingPlay = false;
          lastPlayedAt = 0;
          window.fymPlayMessageSound();
        }
      }
    } catch (e) { audio.volume = v; }
  }
  attachUnlock();
  window.fymPlayMessageSound = function () {
    if (!window.fymSoundEnabled) return;
    var now = Date.now();
    if (now - lastPlayedAt < 900) return;
    lastPlayedAt = now;
    window.fymLastSoundAt = now;
    try {
      audio.pause();
      audio.currentTime = 0;
      audio.volume = 1;
      var pr = audio.play();
      if (pr && pr.catch) pr.catch(function () {
        pendingPlay = true;
        attachUnlock();
      });
    } catch (e) {
      pendingPlay = true;
      attachUnlock();
    }
  };
  fetch('/api/notifications/preferences')
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (d) { if (d && typeof d.soundEnabled === 'boolean') window.fymSoundEnabled = d.soundEnabled; })
    .catch(function () {});
  // Real-time sounds over Socket.IO (session-authenticated). Every new incoming
  // notification or message triggers one chime; polling below is the fallback.
  if (typeof window.io === 'function' && window.fymCurrentUserId) {
    try {
      var socket = window.io({ transports: ['websocket', 'polling'] });
      socket.on('connect', function () { window.fymSocketConnected = true; });
      socket.on('disconnect', function () { window.fymSocketConnected = false; });
      socket.on('new_notification', function () { window.fymPlayMessageSound(); });
      socket.on('new_message', function (data) {
        if (!data || data.to === window.fymCurrentUserId) window.fymPlayMessageSound();
      });
      socket.on('play_notification_sound', function (data) {
        if (!data || data.played !== false) window.fymPlayMessageSound();
      });
    } catch (e) {}
  }
  // Site-wide incoming-message sound fallback: poll the unread total and chime
  // when it increases while the real-time socket is not connected. Skipped on
  // chat pages, which poll the open conversation directly.
  if (window.location.pathname.indexOf('/chat/') !== 0) {
    var lastUnread = null;
    var pollMessages = function () {
      fetch('/api/messages/unread-count-total')
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          if (!d || typeof d.count !== 'number') return;
          if (lastUnread !== null && d.count > lastUnread && !window.fymSocketConnected) window.fymPlayMessageSound();
          lastUnread = d.count;
        })
        .catch(function () {});
    };
    pollMessages();
    setInterval(pollMessages, 8000);
  }
  // Live notification count badges (header bell + bottom-nav Alerts tab), mirroring
  // how the message badge behaves. Creates the badge span if the server rendered none.
  window.fymUpdateNotifBadges = function (count) {
    var label = count > 99 ? '99+' : String(count);
    var bells = document.querySelectorAll('a.notification-bell');
    for (var i = 0; i < bells.length; i++) {
      var b = bells[i].querySelector('.notification-count');
      if (count > 0) {
        if (!b) { b = document.createElement('span'); b.className = 'notification-count'; bells[i].appendChild(b); }
        b.textContent = label;
        b.style.display = 'flex';
      } else if (b) { b.style.display = 'none'; }
    }
    var tabs = document.querySelectorAll('a.bottom-nav-item[href="/notifications"]');
    for (var j = 0; j < tabs.length; j++) {
      var t = tabs[j].querySelector('.bottom-nav-badge');
      if (count > 0) {
        if (!t) { t = document.createElement('span'); t.className = 'bottom-nav-badge'; tabs[j].appendChild(t); }
        t.textContent = label;
        t.style.display = 'flex';
      } else if (t) { t.style.display = 'none'; }
    }
  };
  // Site-wide notification sound fallback + badges: poll the unread notification
  // count and chime when it increases while the real-time socket is disconnected.
  {
    var lastNotifUnread = null;
    var pollNotif = function () {
      fetch('/api/notifications/unread-count')
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          if (!d || typeof d.count !== 'number') return;
          if (lastNotifUnread !== null && d.count > lastNotifUnread && !window.fymSocketConnected) window.fymPlayMessageSound();
          lastNotifUnread = d.count;
          window.fymUpdateNotifBadges(d.count);
        })
        .catch(function () {});
    };
    pollNotif();
    setInterval(pollNotif, 8000);
  }
})();
</script>`;

// Global favorite-heart toggle + toast notifications (injected into every HTML page).
const globalFavScript = `
<script>
(function () {
  if (window.fymFavInit) return;
  window.fymFavInit = true;

  var HEART_ICON = '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path><path d="m8.6 12.5 2.2 2.2 4.4-4.6" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></path></svg>';
  var NEUTRAL_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path><path d="M9.5 12h5"></path></svg>';
  var SUCCESS_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="m8.2 12.4 2.6 2.6 5-5.4"></path></svg>';
  var ERROR_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M12 7.5v5.5M12 16.2h.01"></path></svg>';

  function getStack() {
    var stack = document.getElementById('fymToastStack');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'fymToastStack';
      stack.setAttribute('aria-live', 'polite');
      stack.setAttribute('aria-atomic', 'false');
      document.body.appendChild(stack);
    }
    return stack;
  }

  // window.fymToast(message, type) — type: 'added' | 'removed' | 'success' | 'error' | 'neutral'
  window.fymToast = function (message, type) {
    var known = { added: 1, removed: 1, success: 1, error: 1, neutral: 1 };
    var variant = known[type] ? type : 'neutral';
    var stack = getStack();
    var toast = document.createElement('div');
    toast.className = 'fym-toast fym-toast--' + variant;
    toast.setAttribute('role', variant === 'error' ? 'alert' : 'status');
    var icon = document.createElement('span');
    icon.className = 'fym-toast-icon';
    icon.innerHTML = variant === 'added' ? HEART_ICON
      : variant === 'success' ? SUCCESS_ICON
      : variant === 'error' ? ERROR_ICON
      : NEUTRAL_ICON;
    var text = document.createElement('span');
    text.className = 'fym-toast-text';
    text.textContent = message;
    toast.appendChild(icon);
    toast.appendChild(text);
    stack.appendChild(toast);
    while (stack.children.length > 3) stack.removeChild(stack.firstElementChild);
    var dismissed = false;
    function dismiss() {
      if (dismissed) return;
      dismissed = true;
      toast.classList.add('is-leaving');
      setTimeout(function () { if (toast.parentNode) toast.parentNode.removeChild(toast); }, 280);
    }
    var timer = setTimeout(dismiss, 3000);
    toast.addEventListener('mouseenter', function () { clearTimeout(timer); });
    toast.addEventListener('mouseleave', function () { timer = setTimeout(dismiss, 1200); });
  };

  function setButtonState(btn, isFav) {
    btn.classList.toggle('is-fav', isFav);
    btn.setAttribute('aria-pressed', isFav ? 'true' : 'false');
    btn.setAttribute('aria-label', isFav ? 'Remove from favorites' : 'Add to favorites');
    btn.setAttribute('title', isFav ? 'Remove from favorites' : 'Add to favorites');
    var svg = btn.querySelector('svg');
    if (svg) svg.setAttribute('fill', isFav ? 'currentColor' : 'none');
    btn.classList.remove('heart-pop');
    void btn.offsetWidth; // restart the animation on rapid toggles
    if (isFav) {
      btn.classList.add('heart-pop');
      var clearPop = function () {
        btn.classList.remove('heart-pop');
        btn.removeEventListener('animationend', clearPop);
      };
      btn.addEventListener('animationend', clearPop);
    }
  }

  function requestJson(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'X-Requested-With': 'fetch',
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: body || '',
      credentials: 'same-origin'
    }).then(function (res) {
      if (!res.ok) throw new Error('Favorite request failed');
      return res.json();
    });
  }

  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (!form || !form.matches) return;
    var action = form.getAttribute('action') || '';
    var isToggle = /^\\/favorite\\/\\d+$/.test(action) || form.classList.contains('fav-form') || form.classList.contains('card-fav');
    var isRemove = /^\\/favorite\\/\\d+\\/remove$/.test(action);
    if (!isToggle && !isRemove) return;

    e.preventDefault();
    if (form.dataset.favBusy === '1') return;
    form.dataset.favBusy = '1';

    var id = form.dataset.favId || (action.match(/\\/favorite\\/(\\d+)/) || [])[1];
    requestJson(action, 'redirect=' + encodeURIComponent(location.pathname + location.search)).then(function (data) {
      form.dataset.favBusy = '0';
      var isFav = !!data.favorited && !isRemove;
      if (id) {
        document.querySelectorAll('[data-fav-id="' + id + '"]').forEach(function (f) {
          var btn = f.querySelector('.card-fav-btn, .fav-btn');
          if (btn) setButtonState(btn, isFav);
        });
      }
      window.fymToast(isFav ? 'Added to favorites!' : 'Removed from favorites.', isFav ? 'added' : 'removed');
      if (isRemove) {
        var card = form.closest('.profile-card');
        if (card) {
          card.style.transition = 'opacity .25s ease, transform .25s ease';
          card.style.opacity = '0';
          card.style.transform = 'scale(.96)';
          setTimeout(function () { card.remove(); }, 260);
        }
      }
    }).catch(function () {
      // Graceful fallback: let the classic form POST complete normally.
      form.dataset.favBusy = '0';
      var hidden = document.createElement('input');
      hidden.type = 'hidden';
      hidden.name = 'redirect';
      hidden.value = location.pathname + location.search;
      form.appendChild(hidden);
      form.submit();
    });
  }, false);
})();
</script>`;

// The Back button is only shown on pages that are a sub-step or a detail view
// (top-level destinations like the homepage, dashboard, messages, favorites,
// account, notifications, buy-coins, admin section tabs and auth landing
// pages are reachable from the main navigation and don't need one).
const BACK_BUTTON_ROUTES = [
    /^\/profile\/[^/]+$/,
    /^\/male-profile\/[^/]+$/,
    /^\/chat\/[^/]+$/,
    /^\/buy-coins\/upload$/,
    /^\/buy-coins\/bank-transfer$/,
    /^\/buy-coins\/crypto\/success$/,
    /^\/upload-proof$/,
    /^\/verify-email$/,
    /^\/verify-phone$/,
    /^\/account\/verify-email$/,
    /^\/forgot-password\/verify$/,
    /^\/reset-password$/,
    /^\/admin\/users\/[^/]+\/(?:view|edit)$/,
    /^\/admin\/reports\/[^/]+$/,
    /^\/admin\/album\/[^/]+$/,
    /^\/admin\/chats\/[^/]+\/[^/]+$/
];

function normalizeBackPath(reqPath) {
    return String(reqPath || '/').replace(/\/+$/, '') || '/';
}

function requiresBackButton(reqPath) {
    const normalized = normalizeBackPath(reqPath);
    return BACK_BUTTON_ROUTES.some(rx => rx.test(normalized));
}

// Logical fallback destination for the shared Back button when there is no
// useful same-origin history to return to.
function getBackFallback(req) {
    const p = normalizeBackPath(req.path);
    if (p === '/buy-coins/upload' || p === '/buy-coins/bank-transfer' || p === '/buy-coins/crypto/success' || p === '/upload-proof') return '/buy-coins';
    if (p === '/account/verify-email') return '/account';
    if (p.startsWith('/chat/')) return '/messages';
    if (p === '/verify-email') return (req.session && req.session.userId) ? '/account' : '/login';
    if (p === '/verify-phone') return '/login';
    if (p === '/forgot-password/verify') return '/forgot-password';
    if (p === '/reset-password') return '/login';
    if (p.startsWith('/admin/users/')) return '/admin/users';
    if (p.startsWith('/admin/reports/')) return '/admin/reports';
    if (p.startsWith('/admin/album/')) return '/admin/users';
    if (p.startsWith('/admin/chats/')) return '/admin/chats';
    if (p.startsWith('/admin')) return '/admin';
    if (req.session && req.session.userId) return '/dashboard';
    return '/';
}

function renderBackButton(req) {
    const fallback = getBackFallback(req);
    return `<a href="${fallback}" class="back-button" aria-label="Go back" title="Back" onclick="event.preventDefault(); var r = document.referrer; if (r && r.indexOf(location.origin) === 0 && !r.includes('upload') && !r.includes('proof') && !r.includes('login') && !r.includes('register')) { history.back(); } else { location.href = ${JSON.stringify(fallback)}; } return false;"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 12H5"></path><path d="m12 19-7-7 7-7"></path></svg><span class="back-button-label">Back</span></a>`;
}

// Queue a styled toast to display after the next redirect. This replaces the
// old browser alert() popups with the app's polished toast notifications.
function setFlashToast(req, message, type) {
    if (!req || !req.session) return;
    req.session.flashToast = {
        message: String(message || ''),
        type: String(type || 'success')
    };
}

function sendToastRedirect(req, res, message, type, location) {
    setFlashToast(req, message, type);
    return res.redirect(location || '/');
}

// ==========================================
// REFERRAL, ANTI-FRAUD, PHONE & CHAT INVITE HELPERS
// ==========================================
const REFERRAL_COOKIE_NAME = 'fym_ref';
const DEVICE_COOKIE_NAME = 'fym_device_id';
const REFERRAL_COOKIE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function parseCookieHeader(req) {
    const out = {};
    const raw = req && req.headers ? String(req.headers.cookie || '') : '';
    if (!raw) return out;
    raw.split(';').forEach(part => {
        const idx = part.indexOf('=');
        if (idx < 0) return;
        const key = part.slice(0, idx).trim();
        if (!key) return;
        let val = part.slice(idx + 1).trim();
        try { val = decodeURIComponent(val); } catch (e) {}
        out[key] = val;
    });
    return out;
}

function getCookieFromRequest(req, name) {
    return parseCookieHeader(req)[name] || '';
}

function normalizeReferralCode(value) {
    return String(value == null ? '' : value).trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 40);
}

function findReferralLinkByCode(code) {
    const normalized = normalizeReferralCode(code);
    if (!normalized) return null;
    return referralLinks.find(link =>
        normalizeReferralCode(link.code) === normalized ||
        normalizeReferralCode(link.slug) === normalized
    ) || null;
}

function getRequestReferralCode(req) {
    const body = req && req.body ? req.body : {};
    const fromBody = normalizeReferralCode(body.ref_code || body.refCode || body.ref || '');
    if (fromBody) return fromBody;
    const fromCookie = normalizeReferralCode(getCookieFromRequest(req, REFERRAL_COOKIE_NAME));
    if (fromCookie) return fromCookie;
    const fromSession = normalizeReferralCode(req && req.session ? req.session.referralCode : '');
    return fromSession || '';
}

function getPromoterNameForRequest(req) {
    const link = findReferralLinkByCode(getRequestReferralCode(req));
    return link ? link.promoter_name : 'Direct / Organic';
}

function attributeReferralToUser(user, req) {
    if (!user) return null;
    const code = getRequestReferralCode(req);
    const link = code ? findReferralLinkByCode(code) : null;
    if (!link || !link.is_active) {
        user.referred_by_link_id = null;
        user.referred_by_name = null;
        return null;
    }
    user.referred_by_link_id = link.id;
    user.referred_by_name = link.promoter_name;
    link.signups_count = (Number(link.signups_count) || 0) + 1;
    if (req && req.session) delete req.session.referralCode;
    saveReferralLinksNow();
    return link;
}

function sanitizeDeviceId(value) {
    return String(value == null ? '' : value).trim().replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 160);
}

function getClientIp(req) {
    const xff = req && req.headers ? String(req.headers['x-forwarded-for'] || '') : '';
    let ip = xff ? xff.split(',')[0].trim() : '';
    if (!ip) ip = (req && (req.ip || (req.socket && req.socket.remoteAddress))) || '';
    ip = String(ip || '').trim();
    if (ip.indexOf('::ffff:') === 0) ip = ip.slice(7);
    if (ip === '::1') ip = '127.0.0.1';
    return ip;
}

function isNigeriaTimezone(tz) {
    const value = String(tz == null ? '' : tz).trim();
    return /^Africa\/Lagos$/i.test(value) || /^WAT$/i.test(value);
}

function isInsideNigeria(lat, lng) {
    const latNum = Number(lat);
    const lngNum = Number(lng);
    if (!Number.isFinite(latNum) || !Number.isFinite(lngNum)) return false;
    return latNum >= 4.0 && latNum <= 14.0 && lngNum >= 2.5 && lngNum <= 15.0;
}

function phoneCountryOptions(selected) {
    const countries = [
        ['+1', 'US/Canada'], ['+44', 'United Kingdom'], ['+61', 'Australia'], ['+64', 'New Zealand'],
        ['+33', 'France'], ['+49', 'Germany'], ['+34', 'Spain'], ['+39', 'Italy'], ['+31', 'Netherlands'],
        ['+32', 'Belgium'], ['+41', 'Switzerland'], ['+46', 'Sweden'], ['+47', 'Norway'], ['+45', 'Denmark'],
        ['+358', 'Finland'], ['+353', 'Ireland'], ['+351', 'Portugal'], ['+43', 'Austria'], ['+48', 'Poland'],
        ['+420', 'Czechia'], ['+30', 'Greece'], ['+90', 'Turkey'], ['+971', 'United Arab Emirates'],
        ['+966', 'Saudi Arabia'], ['+972', 'Israel'], ['+91', 'India'], ['+92', 'Pakistan'], ['+880', 'Bangladesh'],
        ['+94', 'Sri Lanka'], ['+65', 'Singapore'], ['+60', 'Malaysia'], ['+63', 'Philippines'], ['+66', 'Thailand'],
        ['+84', 'Vietnam'], ['+62', 'Indonesia'], ['+81', 'Japan'], ['+82', 'South Korea'], ['+86', 'China'],
        ['+852', 'Hong Kong'], ['+27', 'South Africa'], ['+254', 'Kenya'], ['+255', 'Tanzania'], ['+256', 'Uganda'],
        ['+250', 'Rwanda'], ['+233', 'Ghana'], ['+225', 'Ivory Coast'], ['+221', 'Senegal'], ['+20', 'Egypt'],
        ['+212', 'Morocco'], ['+213', 'Algeria'], ['+216', 'Tunisia'], ['+55', 'Brazil'], ['+52', 'Mexico'],
        ['+54', 'Argentina'], ['+56', 'Chile'], ['+57', 'Colombia'], ['+51', 'Peru'], ['+58', 'Venezuela']
    ];
    const current = String(selected || '+1');
    return countries.map(([dial, label]) =>
        `<option value="${dial}"${dial === current ? ' selected' : ''}>${label} (${dial})</option>`
    ).join('');
}

function normalizeSubmittedPhone(body) {
    const rawPhone = String((body && body.phone) || '').trim();
    const rawCc = String((body && (body.phone_country_code || body.phoneCountryCode)) || '').trim();
    let phoneDigits = rawPhone.replace(/\D/g, '');
    let ccDigits = rawCc.replace(/\D/g, '');
    if (!phoneDigits) return { e164: '', countryCode: ccDigits ? '+' + ccDigits : '', national: '' };
    if (rawPhone.startsWith('+') || !ccDigits) {
        const fullDigits = phoneDigits;
        if (fullDigits.startsWith('234')) return { e164: '+' + fullDigits, countryCode: '+234', national: fullDigits.slice(3) };
        if (!ccDigits) {
            // Parse a leading country code if the client supplied a full number.
            if (fullDigits.startsWith('1') && fullDigits.length >= 11) return { e164: '+' + fullDigits, countryCode: '+1', national: fullDigits.slice(1) };
            return { e164: '+' + fullDigits, countryCode: '', national: fullDigits };
        }
        // A leading + was supplied together with a select value; trust an explicit +234.
        if (rawPhone.startsWith('+234') || fullDigits.startsWith('234')) {
            return { e164: '+' + fullDigits, countryCode: '+234', national: fullDigits.slice(3) };
        }
    }
    if (!ccDigits) ccDigits = '1';
    let national = phoneDigits;
    if (national.startsWith('0') && ccDigits !== '1') national = national.slice(1);
    return { e164: '+' + ccDigits + national, countryCode: '+' + ccDigits, national };
}

function isSmsConfigured() {
    const sid = String(process.env.TWILIO_ACCOUNT_SID || '').trim();
    const token = String(process.env.TWILIO_AUTH_TOKEN || '').trim();
    const from = String(process.env.TWILIO_FROM_NUMBER || '').trim();
    const apiUrl = String(process.env.SMS_API_URL || '').trim();
    const apiKey = String(process.env.SMS_API_KEY || '').trim();
    return !!(sid && token && from) || !!(apiUrl && apiKey);
}

async function sendSms(to, body) {
    const sid = String(process.env.TWILIO_ACCOUNT_SID || '').trim();
    const token = String(process.env.TWILIO_AUTH_TOKEN || '').trim();
    const from = String(process.env.TWILIO_FROM_NUMBER || '').trim();
    if (sid && token && from) {
        try {
            const params = new URLSearchParams({ To: to, From: from, Body: body });
            const res = await fetch('https://api.twilio.com/2010-04-01/Accounts/' + encodeURIComponent(sid) + '/Messages.json', {
                method: 'POST',
                headers: {
                    Authorization: 'Basic ' + Buffer.from(sid + ':' + token).toString('base64'),
                    'Content-Type': 'application/x-www-form-urlencoded'
                },
                body: params.toString()
            });
            return { sent: res.ok, configured: true };
        } catch (err) {
            return { sent: false, configured: true, error: err.message };
        }
    }
    const apiUrl = String(process.env.SMS_API_URL || '').trim();
    const apiKey = String(process.env.SMS_API_KEY || '').trim();
    if (apiUrl && apiKey) {
        try {
            const payload = { to, message: body, from: String(process.env.SMS_FROM || '').trim() };
            const res = await fetch(apiUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
                body: JSON.stringify(payload)
            });
            return { sent: res.ok, configured: true };
        } catch (err) {
            return { sent: false, configured: true, error: err.message };
        }
    }
    return { sent: false, configured: false };
}

function setDevPhoneOtp(req, user, code) {
    if (isSmsConfigured() || !req.session || !user) return;
    const map = req.session.devPhoneOtps || (req.session.devPhoneOtps = {});
    map[user.id] = code;
}
function getDevPhoneOtp(req, user) {
    if (isSmsConfigured() || !req.session || !req.session.devPhoneOtps || !user) return null;
    return req.session.devPhoneOtps[user.id] || null;
}
function clearDevPhoneOtp(req, user) {
    if (req.session && req.session.devPhoneOtps && user) delete req.session.devPhoneOtps[user.id];
}

async function issuePhoneOtp(req, user) {
    if (!user) return { sent: false, devCode: null, retryAfter: 60 };
    const code = generateOtpCode();
    user.phoneOtpHash = hashOtpCode(code, 'phone', user);
    user.phoneOtpExpires = Date.now() + OTP_VERIFY_TTL_MS;
    user.phoneOtpLastSentAt = Date.now();
    user.phoneOtpAttempts = 0;
    const siteName = String(process.env.SMTP_FROM_NAME || 'FindYourMatch').trim() || 'FindYourMatch';
    const result = await sendSms(user.phoneE164, `${siteName} verification code: ${code}. It expires in 10 minutes.`);
    const configured = isSmsConfigured();
    const devCode = configured ? null : code;
    if (!result.sent) {
        console.log('DEV phone OTP for ' + (user.phoneE164 || user.id) + ': ' + code);
        if (!configured) setDevPhoneOtp(req, user, code);
    }
    return { sent: !!result.sent, configured, devCode, retryAfter: Math.ceil(OTP_RESEND_COOLDOWN_MS / 1000) };
}

function phoneOtpCooldownRemaining(user) {
    const last = user && user.phoneOtpLastSentAt ? Number(user.phoneOtpLastSentAt) : 0;
    const remainingMs = last + OTP_RESEND_COOLDOWN_MS - Date.now();
    return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
}

function checkPhoneOtpCode(user, rawCode) {
    const code = String(rawCode == null ? '' : rawCode).replace(/\D/g, '');
    if (code.length !== OTP_LENGTH) return { ok: false, error: 'Please enter the 6-digit code.' };
    if (!user || !user.phoneOtpHash || !user.phoneOtpExpires) {
        return { ok: false, error: 'That code is invalid or has expired. Please request a new code.' };
    }
    if (Date.now() > Number(user.phoneOtpExpires)) {
        user.phoneOtpHash = null;
        user.phoneOtpExpires = null;
        return { ok: false, error: 'That code has expired. Please request a new code.', expired: true };
    }
    if ((Number(user.phoneOtpAttempts) || 0) >= OTP_MAX_ATTEMPTS) {
        return { ok: false, error: 'Too many incorrect attempts. Please request a new code.', locked: true };
    }
    if (!otpHashesMatch(user.phoneOtpHash, hashOtpCode(code, 'phone', user))) {
        user.phoneOtpAttempts = (Number(user.phoneOtpAttempts) || 0) + 1;
        if (user.phoneOtpAttempts >= OTP_MAX_ATTEMPTS) {
            return { ok: false, error: 'Too many incorrect attempts. Please request a new code.', locked: true };
        }
        const left = OTP_MAX_ATTEMPTS - user.phoneOtpAttempts;
        return { ok: false, error: 'Incorrect code. Please check the digits and try again (' + left + ' attempt' + (left === 1 ? '' : 's') + ' left).' };
    }
    return { ok: true };
}

function clearPhoneOtp(user) {
    if (!user) return;
    user.phoneOtpHash = null;
    user.phoneOtpExpires = null;
    user.phoneOtpAttempts = 0;
}

async function checkIpReputation(ip) {
    const key = String(process.env.IP_CHECK_API_KEY || '').trim();
    const template = String(process.env.IP_CHECK_API_URL || '').trim();
    const provider = String(process.env.IP_CHECK_PROVIDER || 'proxycheck').trim().toLowerCase();
    const providerNeedsKey = provider === 'ipinfo' || provider === 'ipqualityscore' || provider === 'ipqs';
    if ((!key && providerNeedsKey) || (!key && template && /\{key\}/.test(template))) {
        return { ok: false, configured: false, error: 'IP_CHECK_API_KEY missing', country: '', isVpn: null, isProxy: false, isDatacenter: false, isBlockedNetwork: false };
    }
    const hostPattern = /(data\s*center|datacenter|hosting|cloud|vpn|proxy|tor exit|m247|nordvpn|expressvpn|surfshark|digitalocean|amazon|aws|google cloud|microsoft azure|linode|vultr|ovh|hetzner|oracle cloud|cloudflare)/i;
    let url;
    if (template) {
        url = template.replace(/\{key\}/g, encodeURIComponent(key)).replace(/\{ip\}/g, encodeURIComponent(ip));
    } else if (provider === 'ipinfo') {
        url = 'https://ipinfo.io/' + encodeURIComponent(ip) + '/json?token=' + encodeURIComponent(key);
    } else if (provider === 'ipqualityscore' || provider === 'ipqs') {
        url = 'https://ipqualityscore.com/api/json/ip/' + encodeURIComponent(key) + '/' + encodeURIComponent(ip) + '?strictness=1&allow_public_access_points=true&fast=true';
    } else {
        // ProxyCheck.io (default): https://proxycheck.io/v2/{ip}?key=...&vpn=1&asn=1&risk=1
        // Works keyless on the free tier when no key is configured.
        url = 'https://proxycheck.io/v2/' + encodeURIComponent(ip) + (key ? '?key=' + encodeURIComponent(key) + '&' : '?') + 'vpn=1&asn=1&risk=1';
    }
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        const res = await fetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
        clearTimeout(timer);
        if (!res.ok) return { ok: false, configured: true, error: 'HTTP ' + res.status, country: '', isVpn: null, isProxy: false, isDatacenter: false, isBlockedNetwork: false };
        const data = await res.json();
        if (!data || data.success === false || String(data.status || '').toLowerCase() === 'error' || String(data.status || '').toLowerCase() === 'denied') {
            return { ok: false, configured: true, error: String((data && (data.message || data.error)) || 'IP check failed'), country: '', isVpn: null, isProxy: false, isDatacenter: false, isBlockedNetwork: false };
        }

        // ProxyCheck.io response keyed by the queried IP.
        const proxyNode = !template && provider !== 'ipinfo' && provider !== 'ipqualityscore' && provider !== 'ipqs'
            ? (data[ip] || (Object.values(data).find(v => v && typeof v === 'object' && (v.isocode || v.country || v.proxy)) || null))
            : null;
        if (proxyNode) {
            let country = String(proxyNode.isocode || proxyNode.country || '').trim().toUpperCase().slice(0, 2);
            if (country === 'NI') country = 'NG';
            const proxyVal = String(proxyNode.proxy || '').trim().toLowerCase();
            const typeVal = String(proxyNode.type || '').trim().toLowerCase();
            const riskVal = String(proxyNode.risk || '').trim().toLowerCase();
            const providerFlags = [proxyVal, typeVal].some(v => ['yes', 'vpn', 'tor', 'pub', 'web', 'mib', 'dch', 'hosting', 'proxy'].includes(v));
            const isVpn = providerFlags || riskVal === 'high';
            return { ok: true, configured: true, country, isVpn, isProxy: providerFlags, isDatacenter: typeVal === 'hosting' || typeVal === 'dch', isBlockedNetwork: isVpn, rawVpn: proxyVal === 'yes' || typeVal === 'vpn' };
        }

        // IPinfo response.
        if (!template && provider === 'ipinfo') {
            const country = String(data.country || '').trim().toUpperCase().slice(0, 2);
            const privacy = data.privacy || {};
            const vpn = !!(privacy.vpn || privacy.proxy || privacy.tor || privacy.relay || privacy.hosting);
            const proxy = !!(privacy.proxy || privacy.vpn);
            const datacenter = !!(privacy.hosting || hostPattern.test(String(data.org || '')));
            const isVpn = !!(vpn || datacenter);
            return { ok: true, configured: true, country, isVpn, isProxy: proxy, isDatacenter: datacenter, isBlockedNetwork: isVpn, rawVpn: !!(privacy.vpn || privacy.proxy) };
        }

        // IPQualityScore / custom JSON response.
        let country = String(data.country_code || data.country || '').trim().toUpperCase();
        if (country === 'NIGERIA' || country === 'FEDERAL REPUBLIC OF NIGERIA') country = 'NG';
        const vpn = !!(data.vpn || data.active_vpn || data.tor || data.active_tor);
        const proxy = !!(data.proxy || data.is_proxy || data.isProxy);
        const connType = String(data.connection_type || data.connectionType || '');
        const org = String(data.ISP || data.isp || '') + ' ' + String(data.organization || data.asn_organization || '');
        const datacenter = !!(data.is_datacenter || data.datacenter || data.is_datacenter_ip || /data\s*center|datacenter|hosting/i.test(connType) || hostPattern.test(org));
        const isVpn = !!(vpn || proxy || datacenter);
        return { ok: true, configured: true, country, isVpn, isProxy: proxy, isDatacenter: datacenter, isBlockedNetwork: isVpn, rawVpn: vpn };
    } catch (err) {
        return { ok: false, configured: true, error: err && err.name === 'AbortError' ? 'timeout' : String(err && err.message || err), country: '', isVpn: null, isProxy: false, isDatacenter: false, isBlockedNetwork: false };
    }
}

async function checkVoipNumber(phoneE164) {
    const number = String(phoneE164 || '').trim();
    if (!number) return { isVoip: false, checked: false };
    // Twilio Lookup v2 line type intelligence, if Twilio credentials exist.
    const sid = String(process.env.TWILIO_ACCOUNT_SID || '').trim();
    const token = String(process.env.TWILIO_AUTH_TOKEN || '').trim();
    if (sid && token) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 6000);
        try {
            const url = 'https://lookups.twilio.com/v2/PhoneNumbers/' + encodeURIComponent(number) + '?Fields=line_type_intelligence';
            const res = await fetch(url, { headers: { Authorization: 'Basic ' + Buffer.from(sid + ':' + token).toString('base64') }, signal: controller.signal });
            if (res.ok) {
                const data = await res.json();
                const lineType = String((data.line_type_intelligence && data.line_type_intelligence.line_type) || data.lineType || data.line_type || '');
                if (/voip/i.test(lineType)) return { isVoip: true, checked: true, provider: 'twilio', lineType };
            }
        } catch (err) {} finally { clearTimeout(timer); }
    }
    // IPQualityScore phone validation, if IP_CHECK_API_KEY exists.
    const ipqsKey = String(process.env.IP_CHECK_API_KEY || '').trim();
    if (ipqsKey) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 6000);
        try {
            const phoneUrl = String(process.env.IP_CHECK_PHONE_URL || '').trim()
                ? String(process.env.IP_CHECK_PHONE_URL).replace(/\{key\}/g, encodeURIComponent(ipqsKey)).replace(/\{phone\}/g, encodeURIComponent(number))
                : 'https://ipqualityscore.com/api/json/phone/' + encodeURIComponent(ipqsKey) + '/' + encodeURIComponent(number);
            const res = await fetch(phoneUrl, { signal: controller.signal });
            if (res.ok) {
                const data = await res.json();
                const lineType = String(data.line_type || data.lineType || data.type || '');
                if (data.voip === true || data.is_voip === true || /voip/i.test(lineType)) {
                    return { isVoip: true, checked: true, provider: 'ipqs', lineType };
                }
                if (data.success !== false) return { isVoip: false, checked: true, provider: 'ipqs', lineType };
            }
        } catch (err) {} finally { clearTimeout(timer); }
    }
    // Local heuristic fallback for known non-geographic / VoIP ranges.
    const digits = number.replace(/\D/g, '');
    const extraPrefixes = String(process.env.VOIP_PREFIXES || '').split(',').map(s => s.replace(/\D/g, '')).filter(Boolean);
    // Common non-geographic / premium / VoIP prefixes in E.164 form.
    const voipPrefixes = [
        '1800', '1808', '1844', '1855', '1866', '1870', '1877', '1878', '1888',
        '44800', '44808', '44845', '44870', '44909',
        '1900'
    ].concat(extraPrefixes);
    if (voipPrefixes.some(prefix => digits.startsWith(prefix))) {
        return { isVoip: true, checked: true, provider: 'heuristic' };
    }
    return { isVoip: false, checked: false };
}

function recordBlockedAttempt(data) {
    const entry = {
        id: blockedAttemptIdCounter++,
        promoter_name: data.promoterName || 'Direct / Organic',
        ip_address: data.ip || '',
        detected_country: data.detectedCountry || '',
        timezone: data.timezone || '',
        is_vpn: data.isVpn === null || data.isVpn === undefined ? null : !!data.isVpn,
        reason: data.reason || (Array.isArray(data.reasons) ? data.reasons.join('; ') : 'Blocked'),
        created_at: new Date(),
        device_id: data.deviceId || null,
        gps_status: data.gpsStatus || null,
        gps_lat: Number.isFinite(Number(data.gpsLat)) && data.gpsLat !== null && data.gpsLat !== '' ? Number(data.gpsLat) : null,
        gps_lng: Number.isFinite(Number(data.gpsLng)) && data.gpsLng !== null && data.gpsLng !== '' ? Number(data.gpsLng) : null,
        phone: data.phone || '',
        gender: 'male',
        reasons: Array.isArray(data.reasons) ? data.reasons.slice() : undefined
    };
    blockedAttempts.push(entry);
    saveBlockedAttemptsNow();
    return entry;
}

async function evaluateMaleSignup(req, body) {
    const reasons = [];
    const timezone = String((body && (body.timezone || body.time_zone)) || '').trim().slice(0, 100);
    const deviceId = sanitizeDeviceId(body && (body.device_id || body.deviceId));
    const gpsStatus = String((body && (body.gps_status || body.gpsStatus)) || 'unavailable').trim().toLowerCase().slice(0, 30);
    const rawLat = body && body.gps_lat;
    const rawLng = body && body.gps_lng;
    const hasRawCoords = rawLat !== undefined && rawLat !== null && rawLat !== '' && rawLng !== undefined && rawLng !== null && rawLng !== '';
    const latNum = hasRawCoords ? Number(rawLat) : NaN;
    const lngNum = hasRawCoords ? Number(rawLng) : NaN;
    const hasCoords = hasRawCoords && Number.isFinite(latNum) && Number.isFinite(lngNum) && latNum >= -90 && latNum <= 90 && lngNum >= -180 && lngNum <= 180;
    const ip = getClientIp(req);
    const phone = normalizeSubmittedPhone(body);

    const [ipCheck, voipCheck] = await Promise.all([
        checkIpReputation(ip),
        checkVoipNumber(phone.e164)
    ]);

    if (!timezone) reasons.push('Timezone unavailable');
    else if (isNigeriaTimezone(timezone)) reasons.push('Nigeria timezone (Africa/Lagos WAT)');

    if (!hasCoords) {
        if (gpsStatus === 'denied') reasons.push('Location permission denied');
        else reasons.push('GPS location unavailable');
    } else if (isInsideNigeria(latNum, lngNum)) {
        reasons.push('GPS location inside Nigeria');
    }

    if (!ipCheck.ok) {
        reasons.push(ipCheck.configured ? 'IP/VPN check failed' : 'IP/VPN check not configured');
    } else {
        if (String(ipCheck.country || '').toUpperCase() === 'NG') reasons.push('IP country Nigeria (NG)');
        if (ipCheck.isVpn) reasons.push('VPN/proxy/data-center IP detected');
    }

    if (!deviceId) {
        reasons.push('Device identifier missing');
    } else {
        const duplicateDevice = users.some(u => u.role === 'user' && sanitizeDeviceId(u.device_id) === deviceId);
        if (duplicateDevice) reasons.push('Duplicate device');
        const seenInNigeria = users.some(u =>
            u.role === 'user' &&
            sanitizeDeviceId(u.device_id) === deviceId &&
            (String(u.detected_country || '').toUpperCase() === 'NG' || isNigeriaTimezone(u.signup_timezone) || isNigeriaTimezone(u.timezone))
        ) || blockedAttempts.some(a =>
            sanitizeDeviceId(a.device_id) === deviceId &&
            (String(a.detected_country || '').toUpperCase() === 'NG' || /nigeria|lagos|WAT|GPS location inside/i.test(String(a.reason || '')))
        );
        if (seenInNigeria) reasons.push('Device previously seen in Nigeria');
    }

    if (!phone.e164 || !/^\+\d{8,15}$/.test(phone.e164) || !phone.countryCode) {
        reasons.push('Valid phone number required');
    } else if (phone.countryCode === '+234' || phone.e164.startsWith('+234')) {
        reasons.push('Nigerian phone number (+234)');
    } else if (voipCheck.isVoip) {
        reasons.push('VoIP phone number not allowed');
    }

    let detectedCountry = ipCheck.ok ? String(ipCheck.country || '').toUpperCase() : '';
    if (!detectedCountry && (isNigeriaTimezone(timezone) || (hasCoords && isInsideNigeria(latNum, lngNum)))) detectedCountry = 'NG';
    const isVpn = ipCheck.ok ? !!ipCheck.isVpn : null;

    return {
        blocked: reasons.length > 0,
        reasons,
        timezone,
        deviceId,
        gpsStatus,
        hasCoords,
        lat: hasCoords ? latNum : null,
        lng: hasCoords ? lngNum : null,
        ip,
        ipCheck,
        voipCheck,
        phone,
        detectedCountry,
        isVpn,
        promoterName: getPromoterNameForRequest(req)
    };
}

function buildFemaleSignupSignals(req, body) {
    const timezone = String((body && (body.timezone || body.time_zone)) || '').trim().slice(0, 100);
    const deviceId = sanitizeDeviceId(body && (body.device_id || body.deviceId));
    const rawLat = body && body.gps_lat;
    const rawLng = body && body.gps_lng;
    const latNum = rawLat !== undefined && rawLat !== null && rawLat !== '' ? Number(rawLat) : NaN;
    const lngNum = rawLng !== undefined && rawLng !== null && rawLng !== '' ? Number(rawLng) : NaN;
    const gpsInside = Number.isFinite(latNum) && Number.isFinite(lngNum) && isInsideNigeria(latNum, lngNum);
    const detectedCountry = (isNigeriaTimezone(timezone) || gpsInside) ? 'NG' : '';
    return {
        timezone,
        deviceId,
        gpsStatus: String((body && (body.gps_status || body.gpsStatus)) || '').trim().toLowerCase().slice(0, 30),
        lat: Number.isFinite(latNum) ? latNum : null,
        lng: Number.isFinite(lngNum) ? lngNum : null,
        ip: getClientIp(req),
        detectedCountry
    };
}

// ==========================================
// CHAT INVITE SCHEDULER / MANAGEMENT
// ==========================================
function seedDefaultChatInvites() {
    users.filter(u => u.role === 'user' && u.gender === 'female' && !u.isBlocked).forEach(female => {
        if (chatInvites.some(inv => inv.femaleId === female.id)) return;
        const now = Date.now();
        chatInvites.push({
            id: chatInviteIdCounter++,
            femaleId: female.id,
            maleId: null,
            message: makeDefaultInviteMessage(female),
            autoMessage: true,
            intervalMinutes: CHAT_INVITE_DEFAULT_INTERVAL_MINUTES,
            active: true,
            createdBy: null,
            createdAt: new Date(now),
            updatedAt: new Date(now),
            lastSentAt: null,
            nextRunAt: new Date(now + CHAT_INVITE_DEFAULT_INTERVAL_MINUTES * 60 * 1000),
            sentCount: 0
        });
    });
    if (chatInvites.length) saveChatInvitesNow();
}

function ensureDefaultInviteForFemale(female) {
    if (!female || female.gender !== 'female' || female.role !== 'user') return null;
    let invite = chatInvites.find(inv => inv.femaleId === female.id);
    if (invite) return invite;
    const now = Date.now();
    invite = {
        id: chatInviteIdCounter++,
        femaleId: female.id,
        maleId: null,
        message: makeDefaultInviteMessage(female),
        autoMessage: true,
        intervalMinutes: CHAT_INVITE_DEFAULT_INTERVAL_MINUTES,
        active: true,
        createdBy: null,
        createdAt: new Date(now),
        updatedAt: new Date(now),
        lastSentAt: null,
        nextRunAt: new Date(now + CHAT_INVITE_DEFAULT_INTERVAL_MINUTES * 60 * 1000),
        sentCount: 0
    };
    chatInvites.push(invite);
    saveChatInvitesNow();
    return invite;
}

function ensureAssignmentForInvite(femaleId, maleId, assignedBy) {
    let assignment = adminAssignments.find(a => a.femaleId === femaleId && a.maleId === maleId);
    if (!assignment) {
        assignment = { femaleId, maleId, assignedAt: new Date(), assignedBy: assignedBy || null, active: true };
        adminAssignments.push(assignment);
        saveUsersNow();
    } else if (!isAssignmentActive(assignment)) {
        assignment.active = true;
        saveUsersNow();
    }
    return assignment;
}

// Once a male replies to a female, the conversation has started and automatic
// chat invites from that female to that male must stop permanently.
function hasMaleRepliedToFemale(maleId, femaleId) {
    return messages.some(m =>
        m && Number(m.from) === Number(maleId) && Number(m.to) === Number(femaleId) && !m.isInvite
    );
}

// When a man replies to a female, immediately switch off targeted recurring
// invites from that female to him. Broadcast invites keep running for other
// men, with replied men filtered out of every delivery.
function stopChatInvitesForRepliedMale(maleId, femaleId) {
    let changed = false;
    chatInvites.forEach(invite => {
        if (Number(invite.femaleId) === Number(femaleId) && Number(invite.maleId) === Number(maleId) && invite.active !== false) {
            invite.active = false;
            invite.stoppedReason = 'male_replied';
            invite.updatedAt = new Date();
            changed = true;
        }
    });
    if (changed) saveChatInvitesNow();
}

function getInviteTargetCandidates(femaleId, invite) {
    if (invite && invite.maleId) {
        const male = users.find(u => u.id === Number(invite.maleId));
        if (male && male.gender === 'male' && male.role === 'user' && !male.isBlocked && isProfileActive(male)) return [male];
        return [];
    }
    const assignedIds = adminAssignments
        .filter(a => a.femaleId === femaleId && isAssignmentActive(a))
        .map(a => a.maleId);
    return assignedIds
        .map(id => users.find(u => u.id === id))
        .filter(m => m && m.gender === 'male' && m.role === 'user' && !m.isBlocked && isProfileActive(m));
}

function getInviteTargetMales(femaleId, invite) {
    return getInviteTargetCandidates(femaleId, invite)
        .filter(male => !hasMaleRepliedToFemale(male.id, femaleId));
}

function deliverChatInvite(invite, opts = {}) {
    if (!invite) return { delivered: 0, reason: 'missing' };
    const female = users.find(u => u.id === Number(invite.femaleId));
    if (!female || female.role !== 'user' || female.gender !== 'female' || female.isBlocked || !isProfileActive(female)) {
        return { delivered: 0, reason: 'inactive_female' };
    }
    if (female.invitesPaused && !opts.force) return { delivered: 0, reason: 'paused' };
    const candidates = getInviteTargetCandidates(female.id, invite);
    const targets = candidates.filter(male => !hasMaleRepliedToFemale(male.id, female.id));
    if (!targets.length) {
        if (candidates.length) return { delivered: 0, reason: 'replied' };
        return { delivered: 0, reason: 'no_targets' };
    }
    const storedText = String(invite.message || '').trim();
    const autoMessage = invite.autoMessage === true || !storedText;
    if (!storedText && invite.autoMessage !== true) return { delivered: 0, reason: 'empty_message' };
    const avoidTexts = new Set(
        messages
            .filter(m => m && m.isInvite)
            .slice(-160)
            .map(m => String(m.originalText || m.text || ''))
            .filter(Boolean)
    );
    let delivered = 0;
    targets.forEach((male, idx) => {
        const maleFirst = String(male.name || 'there').split(' ')[0];
        const rawText = autoMessage
            ? pickRomanticInviteText(male, female, avoidTexts)
            : storedText.replace(/\{male\}/g, maleFirst).replace(/\{female\}/g, String(female.name || '').split(' ')[0]);
        avoidTexts.add(rawText);
        const censor = detectContactInfo(rawText);
        if (invite.maleId) ensureAssignmentForInvite(female.id, male.id, invite.createdBy);
        const message = {
            from: female.id,
            to: male.id,
            type: 'text',
            text: censor.censoredText,
            originalText: rawText,
            censored: censor.hasContact,
            read: false,
            cost: 0,
            time: new Date(Date.now() + idx),
            isInvite: true,
            inviteId: invite.id
        };
        messages.push(message);
        createNotification(male.id, 'message', `New message from ${female.name}`, { fromUserId: female.id, inviteId: invite.id });
        sendRealtimeMessage(message, male.id);
        delivered++;
    });
    if (delivered > 0) {
        invite.lastSentAt = new Date();
        invite.sentCount = (Number(invite.sentCount) || 0) + delivered;
        saveMessagesNow();
        saveSocialNow();
        saveCensorshipNow();
    }
    return { delivered, reason: delivered ? '' : 'no_delivery' };
}

function processDueChatInvites() {
    const now = Date.now();
    let changed = false;
    chatInvites.forEach(invite => {
        if (!invite.active) return;
        const female = users.find(u => u.id === Number(invite.femaleId));
        if (!female || female.role !== 'user' || female.gender !== 'female' || female.isBlocked || !isProfileActive(female) || female.invitesPaused) return;
        const due = !invite.nextRunAt || new Date(invite.nextRunAt).getTime() <= now;
        if (!due) return;
        const result = deliverChatInvite(invite);
        if (result.reason === 'replied' && invite.maleId) {
            // Target male replied and started a conversation: turn this invite off.
            invite.active = false;
            invite.stoppedReason = 'male_replied';
            invite.updatedAt = new Date();
            changed = true;
            return;
        }
        const intervalMs = Math.max(1, Number(invite.intervalMinutes) || CHAT_INVITE_DEFAULT_INTERVAL_MINUTES) * 60 * 1000;
        invite.nextRunAt = new Date(Date.now() + intervalMs);
        changed = true;
    });
    if (changed) saveChatInvitesNow();
}

function escapeHtmlAttribute(value) {
    return escapeHtmlBasic(value).replace(/`/g, '&#96;');
}

// Progressive enhancement for on/off switch forms: submits via fetch, flips
// the switch in place and updates counters; falls back to a normal form POST.
function renderSwitchScript() {
    return `
<script>
(function () {
  if (window.fymSwitchInit) return;
  window.fymSwitchInit = true;
  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (!form || !form.classList || !form.classList.contains('js-switch-form')) return;
    if (!window.fetch || !window.FormData) return;
    e.preventDefault();
    if (form.dataset.busy === '1') return;
    form.dataset.busy = '1';
    var btn = form.querySelector('.switch');
    var body = new URLSearchParams(new FormData(form)).toString();
    fetch(form.action, {
      method: 'POST',
      headers: { 'Accept': 'application/json', 'X-Requested-With': 'fetch', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body,
      credentials: 'same-origin'
    }).then(function (res) {
      if (!res.ok) throw new Error('Request failed');
      return res.json();
    }).then(function (data) {
      form.dataset.busy = '0';
      if (!data || !data.ok) throw new Error('Switch failed');
      var on = !!(data.active !== undefined ? data.active : data.enabled);
      if (btn) {
        btn.classList.toggle('is-on', on);
        btn.setAttribute('aria-checked', on ? 'true' : 'false');
      }
      var hidden = form.querySelector('input[name="enabled"]');
      if (hidden) hidden.value = on ? '0' : '1';
      var row = form.closest('[data-match-row]');
      if (row) row.classList.toggle('is-off', !on);
      var panel = form.closest('[data-switch-panel]');
      if (panel) {
        var switches = panel.querySelectorAll('.js-switch-form .switch');
        var off = 0;
        for (var i = 0; i < switches.length; i++) { if (!switches[i].classList.contains('is-on')) off++; }
        var onCount = switches.length - off;
        panel.querySelectorAll('[data-switch-off-count]').forEach(function (el) { el.textContent = String(off); });
        panel.querySelectorAll('[data-switch-on-count]').forEach(function (el) { el.textContent = String(onCount); });
      }
      var pid = form.dataset.profileId;
      if (pid) {
        document.querySelectorAll('[data-profile-state-for="' + pid + '"]').forEach(function (el) {
          el.textContent = on ? (el.dataset.onLabel || 'ON') : (el.dataset.offLabel || 'OFF');
        });
      }
      if (window.fymToast) {
        var msg = on ? form.dataset.onToast : form.dataset.offToast;
        if (msg) window.fymToast(msg, on ? 'success' : 'neutral');
      }
    }).catch(function () {
      form.dataset.busy = '0';
      HTMLFormElement.prototype.submit.call(form);
    });
  }, false);
})();
</script>`;
}

const responsiveTableScript = `
<script>
(function () {
  function fymLabelTables() {
    var tables = document.querySelectorAll('.table-wrap table.data-table');
    for (var i = 0; i < tables.length; i++) {
      var table = tables[i];
      var head = table.querySelector('thead');
      if (!head) continue;
      var labels = [];
      var ths = head.querySelectorAll('th');
      for (var j = 0; j < ths.length; j++) labels.push((ths[j].textContent || '').trim());
      if (!labels.length) continue;
      table.classList.add('has-head');
      var rows = table.querySelectorAll('tbody tr');
      for (var r = 0; r < rows.length; r++) {
        var cells = rows[r].querySelectorAll('td');
        if (cells.length === 1 && cells[0].classList.contains('empty-row')) continue;
        for (var c = 0; c < cells.length; c++) {
          if (labels[c]) cells[c].setAttribute('data-label', labels[c]);
        }
      }
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fymLabelTables);
  else fymLabelTables();
})();
</script>`;

app.use((req, res, next) => {
    const originalSend = res.send.bind(res);
    res.send = function(body) {
        if (typeof body === 'string' && body.includes('<!DOCTYPE html>')) {
            let html = body;
            if (!html.includes('meta name="viewport"')) {
                html = html.replace('<head>', '<head>\n    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">\n    <meta name="theme-color" content="#e8465f">\n    <meta name="apple-mobile-web-app-capable" content="yes">\n    <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">\n    <meta name="mobile-web-app-capable" content="yes">');
            }
            const headAdds = [];
            if (!html.includes('link rel="manifest"')) {
                headAdds.push('<link rel="manifest" href="/manifest.json">');
            }
            if (!/rel=["'](?:shortcut )?icon["']/i.test(html)) {
                headAdds.push('<link rel="icon" href="/favicon.ico" sizes="any">');
                headAdds.push('<link rel="icon" type="image/png" sizes="256x256" href="/logo.png">');
            }
            if (!html.includes('rel="apple-touch-icon"')) {
                headAdds.push('<link rel="apple-touch-icon" href="/icon-192.png">');
            }
            if (!html.includes('property="og:image"')) {
                const ogImage = escapeHtmlAttribute(getReferralBaseUrl(req) + '/logo.png');
                headAdds.push('<meta property="og:image" content="' + ogImage + '">');
            }
            if (headAdds.length) {
                html = html.replace('</head>', '    ' + headAdds.join('\n    ') + '\n</head>');
            }
            if (!html.includes('fymSoundInit')) {
                const soundUserId = req.session && req.session.userId ? req.session.userId : null;
                const soundBoot = '\n<script>window.fymCurrentUserId = ' + JSON.stringify(soundUserId) + ';</script>\n'
                    + (soundUserId ? '<script src="/socket.io/socket.io.js"></script>\n' : '')
                    + globalSoundScript;
                html = html.replace('</body>', soundBoot + '\n</body>');
            }
            if (!html.includes('fymFavInit')) {
                html = html.replace('</body>', globalFavScript + '\n</body>');
            }
            if (html.includes('class="data-table"') && !html.includes('fymLabelTables')) {
                html = html.replace('</body>', responsiveTableScript + '\n</body>');
            }
            if (!html.includes('serviceWorker.register')) {
                html = html.replace('</body>', '\n<script>\n  if (\'serviceWorker\' in navigator) {\n    window.addEventListener(\'load\', () => {\n      navigator.serviceWorker.register(\'/sw.js\').catch(err => console.log(\'PWA registration failed:\', err));\n    });\n  }\n</script>\n</body>');
            }
            // Persist the referral code in browser storage as well as the cookie.
            if (!html.includes('fymRefInit')) {
                // Only codes validated by the referral middleware (active links)
                // belong here; never persist arbitrary ?ref= values.
                const refCode = normalizeReferralCode(
                    (req.session && req.session.referralCode) ||
                    getCookieFromRequest(req, REFERRAL_COOKIE_NAME) || ''
                );
                const refJson = JSON.stringify(refCode).replace(/</g, '\\u003c');
                html = html.replace('</body>', `<script>
(function () {
  if (window.fymRefInit) return;
  window.fymRefInit = true;
  var code = ${refJson};
  if (code) {
    try { localStorage.setItem('fym_ref_code', code); } catch (e) {}
    try { document.cookie = 'fym_ref=' + encodeURIComponent(code) + '; path=/; max-age=2592000; SameSite=Lax'; } catch (e) {}
    window.fymReferralCode = code;
  } else {
    try { code = localStorage.getItem('fym_ref_code') || ''; } catch (e) {}
    window.fymReferralCode = code || '';
  }
  document.querySelectorAll('input[name="ref_code"]').forEach(function (input) { if (!input.value) input.value = window.fymReferralCode || ''; });
})();
</script>\n</body>`);
            }
            // One-shot flash toast (e.g. "Email verified!", "Password updated! Please log in.")
            if (req.session && req.session.flashToast) {
                const flash = req.session.flashToast;
                delete req.session.flashToast;
                const flashPayload = JSON.stringify({ message: String(flash.message || ''), type: String(flash.type || 'success') }).replace(/</g, '\\u003c');
                html = html.replace('</body>', '<script>window.addEventListener("load", function () { try { var f = ' + flashPayload + '; if (window.fymToast) window.fymToast(f.message, f.type); } catch (e) {} });</script>\n</body>');
            }
            // Shared Back button only on detail / sub-step pages that need a way
            // back (pages that already render their own shared button are skipped
            // by the class check below).
            const reqPath = normalizeBackPath(req.path);
            if (requiresBackButton(reqPath) && !html.includes('class="back-button"')) {
                const backBtn = renderBackButton(req);
                if (html.includes('<div class="nav-content">')) {
                    html = html.replace('<div class="nav-content">', '<div class="nav-content">' + backBtn);
                } else if (/<div class="auth-card[^"]*"[^>]*>/.test(html)) {
                    html = html.replace(/(<div class="auth-card[^"]*"[^>]*>)/, '$1' + backBtn);
                } else if (/<div class="standalone-card[^"]*"[^>]*>/.test(html)) {
                    html = html.replace(/(<div class="standalone-card[^"]*"[^>]*>)/, '$1' + backBtn);
                } else {
                    html = html.replace(/<body([^>]*)>/i, '<body$1>' + backBtn.replace('class="back-button"', 'class="back-button back-floating"'));
                }
            }
            return originalSend(html);
        }
        return originalSend(body);
    };
    next();
});

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOADS_DIR),
    filename: (req, file, cb) => {
        cb(null, `${Date.now()}-${file.originalname}`);
    }
});
const upload = multer({ storage: storage });

// Chat attachments are photos only — audio, video and other files are rejected
// for both male and female users.
const CHAT_IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.heic', '.heif', '.avif']);

function hasImageSignature(filePath) {
    try {
        const fd = fs.openSync(filePath, 'r');
        const buf = Buffer.alloc(16);
        const bytes = fs.readSync(fd, buf, 0, 16, 0);
        fs.closeSync(fd);
        if (bytes < 4) return false;
        // JPEG
        if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return true;
        // PNG
        if (bytes >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47 &&
            buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A) return true;
        // GIF
        const gifHeader = buf.slice(0, 6).toString('ascii');
        if (bytes >= 6 && (gifHeader === 'GIF87a' || gifHeader === 'GIF89a')) return true;
        // WEBP
        if (bytes >= 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return true;
        // BMP
        if (buf[0] === 0x42 && buf[1] === 0x4D) return true;
        // HEIC / HEIF / AVIF
        if (bytes >= 12 && buf.slice(4, 8).toString('ascii') === 'ftyp') {
            const brand = buf.slice(8, 12).toString('ascii');
            if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'avif', 'avis'].includes(brand)) return true;
        }
        return false;
    } catch (err) {
        return false;
    }
}

function isAllowedUploadedPhoto(file) {
    if (!file || !file.path || !file.filename) return false;
    const mime = String(file.mimetype || '').toLowerCase();
    if (!mime.startsWith('image/')) return false;
    const ext = path.extname(String(file.originalname || file.filename || '')).toLowerCase();
    if (!CHAT_IMAGE_EXTENSIONS.has(ext)) return false;
    return hasImageSignature(file.path);
}

function isAllowedStoredPhoto(photoFile) {
    const base = path.basename(String(photoFile || ''));
    if (!base || base !== String(photoFile || '')) return false;
    const ext = path.extname(base).toLowerCase();
    if (!CHAT_IMAGE_EXTENSIONS.has(ext)) return false;
    return hasImageSignature(path.join(UPLOADS_DIR, base));
}

if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

const sessionMiddleware = session({
    secret: process.env.SESSION_SECRET || 'dating-site-secret-2024',
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 7 * 24 * 60 * 60 * 1000 }
});
app.use(sessionMiddleware);
// Share the login session with Socket.IO so real-time sounds only reach the
// signed-in user (socket.request.session.userId).
io.engine.use(sessionMiddleware);

app.use((req, res, next) => {
    if (req.session.userId) {
        const user = users.find(u => u.id === req.session.userId);
        if (user) {
            user.lastActive = new Date();
            user.isOnline = true;
            userSessions.set(user.id, Date.now());
        }
    }
    next();
});

// Track referral links (?ref=CODE): count clicks only for active links, keep
// the code in the session and cookie so it survives browsing and is attributed
// when the visitor signs up.
app.use((req, res, next) => {
    try {
        const rawRef = normalizeReferralCode(req.query && (req.query.ref || req.query.ref_code || req.query.refCode));
        if (rawRef && req.method === 'GET' && !String(req.path || '').startsWith('/api/') && !String(req.path || '').startsWith('/socket.io')) {
            const link = findReferralLinkByCode(rawRef);
            if (link && link.is_active) {
                link.clicks = (Number(link.clicks) || 0) + 1;
                saveReferralLinksNow();
                if (req.session) req.session.referralCode = link.code;
                res.cookie(REFERRAL_COOKIE_NAME, link.code, {
                    maxAge: REFERRAL_COOKIE_MAX_AGE_MS,
                    sameSite: 'lax',
                    path: '/'
                });
            }
        }
    } catch (err) {}
    next();
});

// ==========================================
// HELPERS
// ==========================================
const requireAuth = (req, res, next) => {
    if (req.session.userId) return next();
    res.redirect('/login');
};

const requireAdmin = (req, res, next) => {
    if (!req.session.userId) return res.redirect('/login');
    const user = users.find(u => u.id === req.session.userId);
    if (user && user.role === 'admin') return next();
    res.redirect('/dashboard');
};

// Check if user is male
const isMale = (req, res, next) => {
    const user = users.find(u => u.id === req.session.userId);
    if (user && user.gender === 'male') return next();
    res.status(403).send('Access restricted to male users only');
};

// Check if user is female
const isFemale = (req, res, next) => {
    const user = users.find(u => u.id === req.session.userId);
    if (user && user.gender === 'female') return next();
    res.status(403).send('Access restricted to female users only');
};

function getTrialStatus(user) {
    if (user.gender !== 'male') return { canChat: true, message: '', expired: false };
    if (user.coins > 0) return { canChat: true, message: '', expired: false };
    if (user.isBlocked) return { canChat: false, message: 'Account blocked', expired: true };
    
    if (user.isTrialActive && user.trialStart) {
        const trialMs = user.trialDays * 24 * 60 * 60 * 1000;
        const elapsed = Date.now() - user.trialStart.getTime();
        const remaining = trialMs - elapsed;
        
        if (remaining <= 0) {
            user.isTrialActive = false;
            return {
                canChat: false,
                message: `⏰ Your ${user.trialDays}-day free trial expired! Purchase coins.`,
                expired: true,
                daysLeft: 0
            };
        } else {
            const daysLeft = Math.ceil(remaining / (24 * 60 * 60 * 1000));
            return {
                canChat: true,
                message: `⏰ Free trial: ${daysLeft} days left`,
                expired: false,
                daysLeft
            };
        }
    }
    return { canChat: false, message: 'Purchase coins to chat', expired: true, daysLeft: 0 };
}

function getMaleDailyStatus(userId) {
    const today = new Date().toDateString();
    
    const todaySends = photoSendLogs.filter(log => 
        log.userId === userId && 
        new Date(log.date).toDateString() === today
    );
    
    const todayViews = profileViewLogs.filter(log => 
        log.viewerId === userId && 
        new Date(log.date).toDateString() === today
    );
    
    const todayMessages = messageSendLogs.filter(log => 
        log.userId === userId && 
        new Date(log.date).toDateString() === today
    );
    
    return {
        photos: {
            freeRemaining: Math.max(0, CONFIG.MALE_FREE_PHOTOS_PER_DAY - todaySends.length),
            usedToday: todaySends.length
        },
        views: {
            freeRemaining: Math.max(0, CONFIG.MALE_FREE_PROFILE_VIEWS_PER_DAY - todayViews.length),
            usedToday: todayViews.length
        },
        messages: {
            freeRemaining: Math.max(0, CONFIG.MALE_FREE_MESSAGES_PER_DAY - todayMessages.length),
            usedToday: todayMessages.length
        }
    };
}

function getMaleProfileViewStatus(userId, targetUserId) {
    const today = new Date().toDateString();
    const todayViews = profileViewLogs.filter(log => 
        log.viewerId === userId && 
        new Date(log.date).toDateString() === today
    );
    
    const alreadyViewedToday = todayViews.find(log => log.targetId === targetUserId);
    if (alreadyViewedToday) {
        return { canView: true, cost: 0, reason: 'already_viewed_today' };
    }
    
    const freeRemaining = Math.max(0, CONFIG.MALE_FREE_PROFILE_VIEWS_PER_DAY - todayViews.length);
    
    return {
        canView: true,
        freeRemaining,
        usedToday: todayViews.length,
        cost: freeRemaining > 0 ? 0 : CONFIG.MALE_PROFILE_VIEW_COST,
        isFree: freeRemaining > 0
    };
}

function logPhotoSend(userId, targetId, cost) {
    photoSendLogs.push({ userId, targetId, cost, date: new Date() });
}

function logProfileView(viewerId, targetId, cost) {
    profileViewLogs.push({ viewerId, targetId, cost, date: new Date() });
    
    const targetUser = users.find(u => u.id === targetId);
    if (targetUser) {
        targetUser.profileViews++;
    }
}

function logMessageSend(userId, targetId, cost) {
    messageSendLogs.push({ userId, targetId, cost, date: new Date() });
}

function createNotification(userId, type, text, data = {}) {
    const notification = {
        id: notificationIdCounter++,
        userId,
        type,
        text,
        data,
        read: false,
        createdAt: new Date()
    };
    notifications.push(notification);
    scheduleSaveSocial();
    // Real-time chime for every incoming notification (messages, favorites,
    // payments, assignments, reports, etc.). The client checks soundEnabled and
    // de-duplicates the companion message sound so only one chime plays.
    emitToUser(userId, 'new_notification', {
        id: notification.id,
        type: notification.type,
        text: notification.text,
        createdAt: notification.createdAt
    });
    return notification;
}

// Get chat partners for female user (assigned males who messaged first)
function getFemaleChatPartners(femaleId) {
    const chatPartners = new Set();

    // Get assigned males whose match is switched on and whose profile is active
    const assignedMales = adminAssignments
        .filter(a => a.femaleId === femaleId && isAssignmentActive(a))
        .map(a => a.maleId)
        .filter(maleId => {
            const male = users.find(u => u.id === maleId);
            return male && isProfileActive(male);
        });

    // Check which assigned males sent messages first
    assignedMales.forEach(maleId => {
        const maleSentMessage = messages.find(m =>
            m.from === maleId && m.to === femaleId
        );

        if (maleSentMessage) {
            chatPartners.add(maleId);
        }
    });

    // Also include males where female already replied or sent a chat invite
    messages.forEach(m => {
        if (m.from === femaleId && (m.isInvite || assignedMales.includes(m.to))) {
            const male = users.find(u => u.id === m.to);
            if (male && male.gender === 'male' && male.role === 'user' && isProfileActive(male)) {
                chatPartners.add(m.to);
            }
        }
    });

    return Array.from(chatPartners);
}

// Send notification from admin to specific user or all users
function sendAdminNotification(userId, title, message, type = 'info') {
    const notification = {
        id: notificationIdCounter++,
        userId: userId,
        type: 'admin',
        title: title,
        text: message,
        adminSent: true,
        read: false,
        createdAt: new Date(),
        data: { type: type }
    };
    notifications.push(notification);
    scheduleSaveSocial();
    return notification;
}

// Send to all males
function notifyAllMales(title, message, type = 'info') {
    const males = users.filter(u => u.gender === 'male' && u.role === 'user');
    males.forEach(male => {
        sendAdminNotification(male.id, title, message, type);
    });
}

// Send to all females
function notifyAllFemales(title, message, type = 'info') {
    const females = users.filter(u => u.gender === 'female' && u.role === 'user');
    females.forEach(female => { 
        sendAdminNotification(female.id, title, message, type); 
    });
}

// Send to all users
function notifyAllUsers(title, message, type = 'info') {
    const allUsers = users.filter(u => u.role === 'user');
    allUsers.forEach(user => {
        sendAdminNotification(user.id, title, message, type);
    });
}

// ==========================================
// EMAIL + ACCOUNT SECURITY HELPERS
// ==========================================
// nodemailer is lazy-required so the app still boots if the dependency is missing.
// Real email is only sent when SMTP_* env vars are configured; otherwise callers
// fall back to an on-screen link + in-app notification.
let nodemailer = null;
try { nodemailer = require('nodemailer'); } catch (e) { nodemailer = null; }

// SMTP settings (Brevo / Sendinblue compatible).
// Accept "smtp-relay.brevo.com" or a pasted URL like "https://brevo.com" and
// normalise it to a bare hostname so nodemailer can connect.
const SMTP_HOST = String(process.env.SMTP_HOST || '').replace(/^https?:\/\//i, '').replace(/\/.*$/, '').trim();
const SMTP_PORT = parseInt(process.env.SMTP_PORT || '587', 10) || 587;
const SMTP_USER = String(process.env.SMTP_USER || '').trim();
const SMTP_PASS = String(process.env.SMTP_PASS || '').trim();
// Port 587 uses STARTTLS (secure: false + requireTLS: true); port 465 uses implicit TLS.
const SMTP_SECURE = String(process.env.SMTP_SECURE || '').toLowerCase() === 'true' || SMTP_PORT === 465;
const SMTP_FROM_RAW = String(process.env.MAIL_FROM || process.env.SMTP_FROM || '').trim();
// Reject empty/placeholder senders: Brevo only sends from a verified sender address.
const SMTP_FROM_IS_PLACEHOLDER = !SMTP_FROM_RAW || /YOUR_BREVO|YOUR_|changeme|your@email|no-reply@findyourmatch\.local/i.test(SMTP_FROM_RAW);
const EMAIL_FROM = SMTP_FROM_IS_PLACEHOLDER ? '' : SMTP_FROM_RAW;
// Friendly sender name shown in inboxes, e.g. FindYourMatch <findyourmatch6187@gmail.com>.
const SITE_NAME = String(process.env.SMTP_FROM_NAME || 'FindYourMatch').replace(/[\r\n"<>]/g, '').trim() || 'FindYourMatch';
const EMAIL_FROM_HEADER = EMAIL_FROM ? `"${SITE_NAME}" <${EMAIL_FROM}>` : '';
const SMTP_CONFIGURED = !!(SMTP_HOST && SMTP_USER && SMTP_PASS && EMAIL_FROM);
let emailTransporter = null;

// Startup diagnostic: make it obvious in host logs (e.g. Render) whether real
// email is wired up, so a missing SMTP config never fails silently in production.
if (SMTP_CONFIGURED) {
    console.log('📧 Email: SMTP configured (' + SMTP_HOST + ':' + SMTP_PORT + ', ' + (SMTP_SECURE ? 'TLS' : 'STARTTLS') + ') — From: ' + EMAIL_FROM_HEADER + ' — verification & reset codes will be delivered.');
} else if (SMTP_HOST && SMTP_USER && SMTP_PASS) {
    console.warn('⚠️  Email: SMTP_HOST/USER/PASS are set, but MAIL_FROM/SMTP_FROM is missing or still a placeholder. Set it to your verified Brevo sender email. OTP codes will fall back to an on-screen box.');
} else {
    console.warn('⚠️  Email: SMTP not configured (set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM). Verification/reset codes will be shown on-screen instead of emailed.');
}

// Startup diagnostic for crypto payments as well.
const _startupNowPaymentsKey = getNowPaymentsApiKey();
const _startupNowPaymentsSecret = getNowPaymentsIpnSecret();
if (_startupNowPaymentsKey) {
    console.log('🪙 Crypto: NOWPayments configured' + (_startupNowPaymentsSecret ? ' (API key + IPN secret loaded)' : ' (API key loaded; IPN secret missing)'));
} else {
    console.warn('⚠️  Crypto: NOWPayments not configured. Add NOWPAYMENTS_API_KEY and NOWPAYMENTS_IPN_SECRET to .env or environment variables.');
}

function getEmailTransporter() {
    if (!SMTP_CONFIGURED || !nodemailer) return null;
    if (!emailTransporter) {
        emailTransporter = nodemailer.createTransport({
            host: SMTP_HOST,
            port: SMTP_PORT,
            secure: SMTP_SECURE,
            // STARTTLS is mandatory on submission port 587 (Brevo requirement).
            requireTLS: !SMTP_SECURE && SMTP_PORT === 587,
            auth: { user: SMTP_USER, pass: SMTP_PASS },
            tls: { minVersion: 'TLSv1.2' },
            connectionTimeout: 15000,
            greetingTimeout: 15000,
            socketTimeout: 20000
        });
    }
    return emailTransporter;
}

// Absolute base URL for links inside emails. Prefer APP_BASE_URL (the public
// Render URL); otherwise derive from the request, honouring reverse-proxy headers.
function appUrl(req) {
    if (process.env.APP_BASE_URL) return process.env.APP_BASE_URL.replace(/\/+$/, '');
    if (!req) return '';
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host = req.headers['x-forwarded-host'] || (req.get ? req.get('host') : req.headers.host);
    return proto + '://' + host;
}

// Send an email if a transport is configured. Always resolves to
// { sent: boolean, reason? } so callers can fall back to an on-screen link.
async function sendMail({ to, subject, html, text }) {
    const transporter = getEmailTransporter();
    if (!transporter) return { sent: false, reason: 'no-transport' };
    try {
        await transporter.sendMail({ from: EMAIL_FROM_HEADER, to, subject, html, text: text || '' });
        return { sent: true };
    } catch (err) {
        console.error('sendMail failed:', err.message);
        return { sent: false, error: err.message };
    }
}

function randomToken(bytes = 32) {
    return crypto.randomBytes(bytes).toString('hex');
}

// Branded, email-client-safe HTML shell (table layout + inline styles, works in
// Gmail/Outlook/Apple Mail). Used for verification, password reset and any
// transactional email so every message looks standard and on-brand.
function emailTemplate({ preheader = '', title, paragraphs = [], buttonText, buttonUrl, link, code = '', codeLabel = '', footnote = '' }) {
    const esc = (s) => String(s == null ? '' : s);
    const bodyParas = paragraphs.map(p =>
        `<tr><td style="padding:0 0 16px 0;font-size:15px;line-height:1.6;color:#3c3c43;">${esc(p)}</td></tr>`
    ).join('');
    const codeRow = code ? `
        <tr>
            <td style="padding:6px 0 22px 0;">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                    <tr>
                        <td align="center" style="background:#fff1ec;border:1px solid #f6ddd6;border-radius:16px;padding:20px 12px;">
                            ${codeLabel ? `<div style="font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase;color:#a1747c;padding:0 0 8px 0;">${esc(codeLabel)}</div>` : ''}
                            <div style="font-family:'Courier New',Courier,monospace;font-size:36px;line-height:1.1;font-weight:700;letter-spacing:10px;color:#e8465f;padding-left:10px;">${esc(code)}</div>
                        </td>
                    </tr>
                </table>
            </td>
        </tr>` : '';
    const buttonRow = (buttonText && buttonUrl) ? `
        <tr>
            <td style="padding:10px 0 22px 0;">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                    <tr>
                        <td align="center" style="padding:0;">
                            <a href="${esc(buttonUrl)}" target="_blank" style="background:#e8465f;color:#ffffff;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:700;text-decoration:none;padding:14px 30px;border-radius:999px;display:inline-block;box-shadow:0 6px 16px rgba(232,70,95,0.28);">${esc(buttonText)}</a>
                        </td>
                    </tr>
                </table>
            </td>
        </tr>` : '';
    const linkRow = link ? `
        <tr>
            <td style="padding:0 0 18px 0;font-size:13px;line-height:1.6;color:#6b6b76;">
                Button not working? Paste this link into your browser:<br>
                <a href="${esc(link)}" target="_blank" style="color:#e8465f;text-decoration:underline;word-break:break-all;">${esc(link)}</a>
            </td>
        </tr>` : '';
    const year = new Date().getFullYear();
    return `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${esc(title)}</title>
</head>
<body style="margin:0;padding:0;width:100%;background:#eef0f9;-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;font-size:1px;line-height:1px;">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#eef0f9;">
    <tr>
        <td align="center" style="padding:28px 14px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background:#ffffff;border-radius:18px;overflow:hidden;box-shadow:0 8px 28px rgba(28,32,74,0.08);">
                <tr>
                    <td style="background:#e8465f;background-image:linear-gradient(135deg,#e8465f 0%,#f2586a 55%,#ff7a59 130%);padding:26px 28px;">
                        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                            <tr>
                                <td style="font-family:Arial,Helvetica,sans-serif;color:#ffffff;font-size:21px;font-weight:800;letter-spacing:-0.2px;">
                                    <span style="display:inline-block;vertical-align:middle;width:26px;height:26px;margin-right:9px;background:#ffffff;border-radius:8px;text-align:center;line-height:26px;color:#e8556d;font-size:15px;">&#10084;</span>${esc(SITE_NAME)}
                                </td>
                            </tr>
                        </table>
                    </td>
                </tr>
                <tr>
                    <td style="padding:30px 28px 8px 28px;font-family:Arial,Helvetica,sans-serif;">
                        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                            <tr><td style="padding:0 0 14px 0;font-size:21px;line-height:1.3;font-weight:800;color:#1b1b2f;">${esc(title)}</td></tr>
                            ${bodyParas}
                            ${codeRow}
                            ${buttonRow}
                            ${linkRow}
                        </table>
                    </td>
                </tr>
                <tr>
                    <td style="padding:18px 28px 26px 28px;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.6;color:#8a8a96;border-top:1px solid #eceef6;">
                        ${esc(footnote || ('You are receiving this email because you have a ' + SITE_NAME + ' account.'))}<br>
                        &copy; ${year} ${esc(SITE_NAME)} &middot; All rights reserved.
                    </td>
                </tr>
            </table>
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;">
                <tr><td align="center" style="padding:16px 10px 0 10px;font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#9a9aa6;">This is an automated message, please do not reply.</td></tr>
            </table>
        </td>
    </tr>
</table>
</body>
</html>`;
}

// Shared full-page result screen for auth flows (verify / reset / info).
function authMessagePage({ status = 'info', title, text, cta, extra = '' }) {
    const accent = status === 'success' ? 'var(--md-success)'
        : status === 'error' ? 'var(--md-danger)' : 'var(--md-primary)';
    const iconPath = status === 'success'
        ? '<polyline points="20 6 9 17 4 12"></polyline>'
        : status === 'error'
            ? '<path d="M18 6 6 18M6 6l12 12"></path>'
            : '<circle cx="12" cy="12" r="9"></circle><path d="M12 11v5M12 8h.01"></path>';
    const ctaHtml = cta ? `<a href="${cta.href}" class="btn btn-primary btn-lg btn-block" style="margin-top:18px;">${cta.label}</a>` : '';
    return `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>${title} - FindYourMatch</title>
    <style>${globalStyles}</style>
</head>
<body class="auth-page">
    <div class="auth-card narrow" style="text-align:center;">
        <div class="auth-success-icon" style="color:${accent};border-color:${accent};">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">${iconPath}</svg>
        </div>
        <h2 class="auth-title">${title}</h2>
        <p class="auth-subtitle">${text}</p>
        ${extra}
        ${ctaHtml}
    </div>
</body>
</html>`;
}

// ==========================================
// 6-DIGIT OTP ENGINE (email verification + password reset)
// ==========================================
const OTP_LENGTH = 6;
const OTP_VERIFY_TTL_MS = 10 * 60 * 1000;   // verification codes live 10 minutes
const OTP_RESET_TTL_MS = 10 * 60 * 1000;    // reset codes live 10 minutes
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;   // 60-second resend countdown
const OTP_MAX_ATTEMPTS = 5;

const OTP_PURPOSES = {
    verify: { hash: 'emailOtpHash', expires: 'emailOtpExpires', lastSent: 'emailOtpLastSentAt', attempts: 'emailOtpAttempts', ttl: OTP_VERIFY_TTL_MS },
    reset:  { hash: 'resetOtpHash',  expires: 'resetOtpExpires',  lastSent: 'resetOtpLastSentAt',  attempts: 'resetOtpAttempts',  ttl: OTP_RESET_TTL_MS }
};

function escapeHtmlBasic(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function generateOtpCode() {
    return String(crypto.randomInt(0, 1000000)).padStart(OTP_LENGTH, '0');
}

// Only a salted hash of the code is stored on the user record.
function hashOtpCode(code, purpose, user) {
    return crypto.createHash('sha256').update(purpose + ':' + user.id + ':' + String(code || '').trim()).digest('hex');
}

function otpHashesMatch(a, b) {
    if (!a || !b) return false;
    const ba = Buffer.from(String(a), 'hex');
    const bb = Buffer.from(String(b), 'hex');
    if (!ba.length || ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

function clearOtp(user, purpose) {
    const f = OTP_PURPOSES[purpose];
    if (!user || !f) return;
    user[f.hash] = null;
    user[f.expires] = null;
    user[f.attempts] = 0;
}

function otpCooldownRemaining(user, purpose) {
    const f = OTP_PURPOSES[purpose];
    const last = user && user[f.lastSent] ? user[f.lastSent] : 0;
    const remainingMs = last + OTP_RESEND_COOLDOWN_MS - Date.now();
    return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
}

// Dev-only helper: when SMTP isn't configured, keep the latest code in the
// server-side session so the UI can display it. Never populated when SMTP is live.
function setDevOtp(req, purpose, user, code) {
    if (SMTP_CONFIGURED || !req.session || !user) return;
    const map = req.session.devOtps || (req.session.devOtps = {});
    map[purpose + ':' + user.id] = code;
}

function getDevOtp(req, purpose, user) {
    if (SMTP_CONFIGURED || !req.session || !req.session.devOtps || !user) return null;
    return req.session.devOtps[purpose + ':' + user.id] || null;
}

function clearDevOtp(req, purpose, user) {
    if (req.session && req.session.devOtps && user) delete req.session.devOtps[purpose + ':' + user.id];
}

function checkOtpCode(user, purpose, rawCode) {
    const f = OTP_PURPOSES[purpose];
    const code = String(rawCode == null ? '' : rawCode).replace(/\D/g, '');
    if (code.length !== OTP_LENGTH) return { ok: false, error: 'Please enter the 6-digit code.' };
    if (!user || !user[f.hash] || !user[f.expires]) {
        return { ok: false, error: 'That code is invalid or has expired. Please request a new code.' };
    }
    if (Date.now() > user[f.expires]) {
        clearOtp(user, purpose);
        return { ok: false, error: 'That code has expired. Please request a new code.', expired: true };
    }
    if ((user[f.attempts] || 0) >= OTP_MAX_ATTEMPTS) {
        return { ok: false, error: 'Too many incorrect attempts. Please request a new code.', locked: true };
    }
    if (!otpHashesMatch(user[f.hash], hashOtpCode(code, purpose, user))) {
        user[f.attempts] = (user[f.attempts] || 0) + 1;
        if (user[f.attempts] >= OTP_MAX_ATTEMPTS) {
            return { ok: false, error: 'Too many incorrect attempts. Please request a new code.', locked: true };
        }
        const left = OTP_MAX_ATTEMPTS - user[f.attempts];
        return { ok: false, error: 'Incorrect code. Please check the digits and try again (' + left + ' attempt' + (left === 1 ? '' : 's') + ' left).' };
    }
    return { ok: true };
}

// Generate a fresh 6-digit code, hash it onto the user, and email it.
async function issueOtp(req, user, purpose) {
    const f = OTP_PURPOSES[purpose];
    const code = generateOtpCode();
    user[f.hash] = hashOtpCode(code, purpose, user);
    user[f.expires] = Date.now() + f.ttl;
    user[f.lastSent] = Date.now();
    user[f.attempts] = 0;

    const isReset = purpose === 'reset';
    const ttlMin = Math.round(f.ttl / 60000);
    const subject = isReset ? `Reset your ${SITE_NAME} password` : `${SITE_NAME}: your verification code`;
    const title = isReset ? 'Reset your password' : 'Verify your email';
    const paragraphs = isReset
        ? [
            'Hi ' + (user.name || 'there') + ',',
            'We received a request to reset your ' + SITE_NAME + ' password. Enter this 6-digit code to continue. It expires in ' + ttlMin + ' minutes.'
        ]
        : [
            'Hi ' + (user.name || 'there') + ', welcome to ' + SITE_NAME + '!',
            'Enter this 6-digit code to confirm your email address and activate your account. It expires in ' + ttlMin + ' minutes.'
        ];
    const html = emailTemplate({
        preheader: isReset ? 'Your ' + SITE_NAME + ' password reset code' : SITE_NAME + ': your verification code',
        title,
        paragraphs,
        code,
        codeLabel: isReset ? 'Password reset code' : 'Email verification code',
        footnote: isReset
            ? 'Didn\'t request this? You can safely ignore this email — your password stays unchanged.'
            : 'Didn\'t create a ' + SITE_NAME + ' account? You can safely ignore this email.'
    });
    const result = await sendMail({
        to: user.email,
        subject,
        html,
        text: (isReset ? 'Your ' + SITE_NAME + ' password reset code: ' : SITE_NAME + ' verification code: ') + code + ' (expires in ' + ttlMin + ' minutes)'
    });
    const devCode = SMTP_CONFIGURED ? null : code;
    if (!result.sent) {
        console.log('DEV ' + purpose + ' OTP for ' + user.email + ': ' + code);
        if (!SMTP_CONFIGURED) setDevOtp(req, purpose, user, code);
    }
    return { sent: !!result.sent, devCode, retryAfter: Math.ceil(OTP_RESEND_COOLDOWN_MS / 1000) };
}

// Best-effort webmail link for the "Open email app" button.
function emailAppUrl(email) {
    const domain = String(email || '').split('@')[1] ? String(email).split('@')[1].toLowerCase() : '';
    if (domain.includes('gmail') || domain.includes('googlemail')) return 'https://mail.google.com/';
    if (domain.includes('outlook') || domain.includes('hotmail') || domain.includes('live') || domain.includes('msn')) return 'https://outlook.live.com/mail/';
    if (domain.includes('yahoo')) return 'https://mail.yahoo.com/';
    if (domain.includes('icloud') || domain.includes('me.com') || domain.includes('mac.com')) return 'https://www.icloud.com/mail/';
    if (domain.includes('proton')) return 'https://mail.proton.me/';
    if (domain.includes('aol')) return 'https://mail.aol.com/';
    if (domain.includes('zoho')) return 'https://mail.zoho.com/';
    return 'mailto:';
}

function otpBoxesHTML() {
    let out = '<div class="otp-inputs" role="group" aria-label="6-digit verification code">';
    for (let i = 0; i < OTP_LENGTH; i++) {
        out += '<input class="otp-digit" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="1" autocomplete="' + (i === 0 ? 'one-time-code' : 'off') + '" aria-label="Digit ' + (i + 1) + '"' + (i === 0 ? ' autofocus' : '') + '>';
    }
    out += '</div><input type="hidden" name="code" id="otpCodeValue" value="">';
    return out;
}

// Shared "Verify Your Email" / "Enter reset code" screen with 6-box OTP input,
// paste support, auto-advance, resend countdown and clear error handling.
function renderOtpPage(req, opts) {
    const isReset = opts.purpose === 'reset';
    const isPhone = opts.kind === 'phone';
    const email = opts.email || '';
    const safeEmail = escapeHtmlBasic(email);
    const title = opts.title || (isReset ? 'Enter reset code' : (isPhone ? 'Verify your phone' : 'Verify your email'));
    const subtitle = isReset
        ? '<div class="otp-neutral-note">If an account exists for this email, a reset code has been sent.</div>Enter the 6-digit code sent to <strong>' + safeEmail + '</strong>.'
        : (isPhone
            ? 'We sent a 6-digit SMS code to <strong>' + safeEmail + '</strong>. Enter it below to verify your phone number.'
            : 'We sent a 6-digit code to <strong>' + safeEmail + '</strong>. Enter it below to verify your account.');
    const devCode = opts.devCode || '';
    const retryAfter = Math.max(0, parseInt(opts.retryAfter, 10) || 0);
    const error = opts.error || '';
    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>${escapeHtmlBasic(title)} - FindYourMatch</title>
    <style>${globalStyles}</style>
</head>
<body class="auth-page">
    <div class="auth-card narrow otp-card">
        <div class="auth-brand">
            <span class="brand-mark" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>
            </span>
            <span class="auth-brand-name">FindYourMatch</span>
        </div>
        <div class="otp-icon" aria-hidden="true">
            ${isPhone
                ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="7" y="2.5" width="10" height="19" rx="2.5"></rect><path d="M11 18.5h2"></path></svg>'
                : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2.5"></rect><path d="m3.5 7.5 8.5 5.8 8.5-5.8"></path></svg>'}
        </div>
        <h2 class="auth-title">${escapeHtmlBasic(title)}</h2>
        <p class="auth-subtitle otp-subtitle">${subtitle}</p>
        <form method="POST" action="${opts.action}" id="otpForm" data-otp-form novalidate>
            ${otpBoxesHTML()}
            <div class="auth-error" id="otpError" role="alert"${error ? '' : ' hidden'}>${escapeHtmlBasic(error)}</div>
            <button type="submit" class="btn btn-primary auth-submit" id="otpSubmit">${isReset ? 'Verify code' : (isPhone ? 'Verify phone' : 'Verify email')}</button>
        </form>
        <div class="otp-actions">
            <button type="button" class="btn btn-outline otp-resend-btn" id="otpResend" data-action="${opts.resendAction}" data-retry="${retryAfter}">Resend code</button>
            <span class="otp-resend-timer" id="otpTimer" aria-live="polite"></span>
        </div>
        ${isPhone ? '' : `
        <a class="btn btn-outline btn-block otp-open-email" href="${emailAppUrl(email)}" target="_blank" rel="noopener">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h16"></path><path d="m13 5 7 7-7 7"></path></svg>
            Open email app
        </a>`}
        <div class="otp-dev-box" id="otpDevBox"${devCode ? '' : ' hidden'}>
            <span class="otp-dev-label">Development mode — ${isPhone ? 'SMS' : 'email'} delivery isn't configured</span>
            <strong class="otp-dev-code" id="otpDevCode">${escapeHtmlBasic(devCode)}</strong>
            <span class="otp-dev-hint">Use this code to continue.</span>
        </div>
        <p class="auth-footer-link"><a href="${opts.backHref || '/login'}">${opts.backLabel || 'Back to Login'}</a></p>
    </div>
    <script>
    (function () {
        var form = document.getElementById('otpForm');
        var inputs = Array.prototype.slice.call(document.querySelectorAll('.otp-digit'));
        var hidden = document.getElementById('otpCodeValue');
        var errorBox = document.getElementById('otpError');
        var submitBtn = document.getElementById('otpSubmit');
        var resendBtn = document.getElementById('otpResend');
        var timerEl = document.getElementById('otpTimer');
        var devBox = document.getElementById('otpDevBox');
        var devCodeEl = document.getElementById('otpDevCode');
        var cooldown = 0;
        var timerId = null;
        var autoTimer = null;
        var submitting = false;

        function codeValue() {
            return inputs.map(function (i) { return i.value.replace(/\\D/g, ''); }).join('');
        }
        function syncHidden() { hidden.value = codeValue(); }
        function showError(msg) {
            errorBox.textContent = msg || '';
            errorBox.hidden = !msg;
            if (msg) {
                form.classList.remove('otp-shake');
                void form.offsetWidth;
                form.classList.add('otp-shake');
            }
        }
        function focusInput(idx) {
            var input = inputs[idx];
            if (!input) return;
            input.focus();
            try { input.select(); } catch (e) {}
        }
        function allFilled() {
            return inputs.every(function (i) { return i.value.length === 1; });
        }
        function fillFrom(startIdx, digits) {
            digits = digits.replace(/\\D/g, '').slice(0, inputs.length - startIdx);
            for (var i = 0; i < digits.length; i++) inputs[startIdx + i].value = digits.charAt(i);
            syncHidden();
            focusInput(Math.min(startIdx + digits.length, inputs.length - 1));
            if (allFilled()) maybeAutoSubmit();
        }
        function maybeAutoSubmit() {
            if (autoTimer) clearTimeout(autoTimer);
            autoTimer = setTimeout(function () { if (allFilled()) submitCode(); }, 220);
        }

        inputs.forEach(function (input, idx) {
            input.addEventListener('input', function () {
                var digits = input.value.replace(/\\D/g, '');
                if (digits.length > 1) { fillFrom(idx, digits); return; }
                input.value = digits.slice(0, 1);
                syncHidden();
                if (input.value && idx < inputs.length - 1) focusInput(idx + 1);
                if (allFilled()) maybeAutoSubmit();
            });
            input.addEventListener('keydown', function (e) {
                if (e.key === 'Backspace' && !input.value && idx > 0) {
                    inputs[idx - 1].value = '';
                    focusInput(idx - 1);
                    syncHidden();
                    e.preventDefault();
                } else if (e.key === 'ArrowLeft' && idx > 0) {
                    focusInput(idx - 1);
                    e.preventDefault();
                } else if (e.key === 'ArrowRight' && idx < inputs.length - 1) {
                    focusInput(idx + 1);
                    e.preventDefault();
                }
            });
            input.addEventListener('paste', function (e) {
                var text = (e.clipboardData || window.clipboardData).getData('text') || '';
                var digits = text.replace(/\\D/g, '');
                if (digits) {
                    e.preventDefault();
                    fillFrom(0, digits);
                }
            });
            input.addEventListener('focus', function () {
                try { input.select(); } catch (e) {}
            });
        });

        function submitCode() {
            if (submitting) return;
            var code = codeValue();
            if (code.length !== 6) { showError('Please enter all 6 digits.'); return; }
            submitting = true;
            submitBtn.disabled = true;
            var original = submitBtn.textContent;
            submitBtn.textContent = 'Verifying...';
            showError('');
            fetch(form.getAttribute('action'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'X-Requested-With': 'fetch' },
                body: JSON.stringify({ code: code }),
                credentials: 'same-origin'
            }).then(function (res) {
                return res.json().catch(function () { return { success: false, error: 'Something went wrong. Please try again.' }; })
                    .then(function (data) { return { ok: res.ok, data: data }; });
            }).then(function (r) {
                if (r.ok && r.data && r.data.success) {
                    window.location = r.data.redirect || '/dashboard';
                    return;
                }
                submitting = false;
                submitBtn.disabled = false;
                submitBtn.textContent = original;
                showError((r.data && r.data.error) || 'That code is incorrect. Please try again.');
                inputs.forEach(function (i) { i.value = ''; });
                syncHidden();
                focusInput(0);
            }).catch(function () {
                submitting = false;
                submitBtn.disabled = false;
                submitBtn.textContent = original;
                showError('Network error. Please check your connection and try again.');
            });
        }

        form.addEventListener('submit', function (e) {
            e.preventDefault();
            if (autoTimer) clearTimeout(autoTimer);
            submitCode();
        });

        function renderTimer() {
            if (cooldown > 0) {
                resendBtn.disabled = true;
                var m = Math.floor(cooldown / 60);
                var s = cooldown % 60;
                timerEl.textContent = 'You can resend in ' + m + ':' + (s < 10 ? '0' : '') + s;
                timerEl.hidden = false;
            } else {
                resendBtn.disabled = false;
                timerEl.textContent = '';
                timerEl.hidden = true;
            }
        }
        function startCooldown(seconds) {
            cooldown = Math.max(0, parseInt(seconds, 10) || 0);
            renderTimer();
            if (timerId) clearInterval(timerId);
            if (cooldown > 0) {
                timerId = setInterval(function () {
                    cooldown -= 1;
                    renderTimer();
                    if (cooldown <= 0) { clearInterval(timerId); timerId = null; }
                }, 1000);
            }
        }

        if (resendBtn) {
            resendBtn.addEventListener('click', function () {
                if (resendBtn.disabled) return;
                resendBtn.disabled = true;
                var label = resendBtn.textContent;
                resendBtn.textContent = 'Sending...';
                fetch(resendBtn.getAttribute('data-action'), {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'X-Requested-With': 'fetch' },
                    body: '{}',
                    credentials: 'same-origin'
                }).then(function (res) {
                    return res.json().catch(function () { return {}; }).then(function (data) { return { ok: res.ok, data: data }; });
                }).then(function (r) {
                    resendBtn.textContent = label;
                    if (r.ok && r.data && r.data.success) {
                        showError('');
                        startCooldown(r.data.retryAfter || 60);
                        if (r.data.devCode && devBox && devCodeEl) {
                            devCodeEl.textContent = r.data.devCode;
                            devBox.hidden = false;
                        }
                        if (window.fymToast) window.fymToast('A new code has been sent.', 'success');
                    } else if (r.data && r.data.retryAfter) {
                        startCooldown(r.data.retryAfter);
                        showError(r.data.error || 'Please wait before requesting another code.');
                    } else {
                        resendBtn.disabled = false;
                        showError((r.data && r.data.error) || 'We could not resend the code. Please try again.');
                    }
                }).catch(function () {
                    resendBtn.textContent = label;
                    resendBtn.disabled = false;
                    showError('Network error. Please check your connection and try again.');
                });
            });
        }

        startCooldown(parseInt(resendBtn.getAttribute('data-retry'), 10) || 0);
        focusInput(0);
    })();
    </script>
</body>
</html>`;
}

// Basic password strength rule shared by the client hints and server validation.
function passwordStrengthError(pw) {
    const p = String(pw == null ? '' : pw);
    if (p.length < 8) return 'Password must be at least 8 characters long.';
    if (!/[A-Za-z]/.test(p) || !/\d/.test(p)) return 'Password must include at least one letter and one number.';
    return '';
}

function passwordToggleBtn(targetId, label) {
    return `<button type="button" class="password-toggle" data-toggle-password="${targetId}" aria-label="Show ${label}" aria-pressed="false">
        <svg class="eye-open" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12Z"></path><circle cx="12" cy="12" r="2.8"></circle></svg>
        <svg class="eye-off" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12Z"></path><circle cx="12" cy="12" r="2.8"></circle><path d="m4 4 16 16"></path></svg>
    </button>`;
}

function renderForgotPasswordPage({ email = '', error = '' } = {}) {
    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>Forgot Password - FindYourMatch</title>
    <style>${globalStyles}</style>
</head>
<body class="auth-page">
    <div class="auth-card narrow">
        <div class="auth-brand">
            <span class="brand-mark" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>
            </span>
            <span class="auth-brand-name">FindYourMatch</span>
        </div>
        <div class="otp-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="9" r="4"></circle><path d="M12 13v3.5"></path><path d="M5.5 20.5a6.5 6.5 0 0 1 13 0"></path></svg>
        </div>
        <h2 class="auth-title">Forgot your password?</h2>
        <p class="auth-subtitle">Enter the email linked to your account and we'll send you a 6-digit reset code.</p>
        <form method="POST" action="/forgot-password" novalidate>
            <div class="form-group">
                <label for="fp-email">Email</label>
                <input id="fp-email" type="email" name="email" required autocomplete="email" placeholder="your@email.com" value="${escapeHtmlBasic(email)}">
            </div>
            <div class="auth-error" role="alert"${error ? '' : ' hidden'}>${escapeHtmlBasic(error)}</div>
            <button type="submit" class="btn btn-primary auth-submit">Send reset code</button>
        </form>
        <p class="auth-footer-link"><a href="/login">Back to Login</a></p>
    </div>
</body>
</html>`;
}

// Step 3 of password reset: "Create New Password" form with show/hide toggles
// and a live strength meter. Used by both the OTP flow and legacy token links.
function renderNewPasswordPage({ email = '', error = '', mode = 'otp', token = '' } = {}) {
    const hidden = mode === 'token'
        ? `<input type="hidden" name="token" value="${escapeHtmlBasic(token)}">`
        : '<input type="hidden" name="flow" value="otp">';
    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>Create New Password - FindYourMatch</title>
    <style>${globalStyles}</style>
</head>
<body class="auth-page">
    <div class="auth-card narrow">
        <div class="auth-brand">
            <span class="brand-mark" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>
            </span>
            <span class="auth-brand-name">FindYourMatch</span>
        </div>
        <div class="otp-icon otp-icon--lock" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="10.5" width="16" height="10" rx="2.5"></rect><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"></path></svg>
        </div>
        <h2 class="auth-title">Create New Password</h2>
        <p class="auth-subtitle">Choose a new password for <strong>${escapeHtmlBasic(email)}</strong>.</p>
        <form method="POST" action="/reset-password" id="newPasswordForm" novalidate>
            ${hidden}
            <div class="form-group">
                <label for="newPassword">New Password</label>
                <div class="password-field">
                    <input id="newPassword" type="password" name="newPassword" required minlength="8" autocomplete="new-password" placeholder="At least 8 characters">
                    ${passwordToggleBtn('newPassword', 'new password')}
                </div>
                <div class="password-strength" aria-hidden="true"><span class="password-strength-bar" id="passwordStrengthBar"></span></div>
                <p class="password-hint" id="passwordHint">Use 8+ characters with a mix of letters and numbers.</p>
            </div>
            <div class="form-group">
                <label for="confirmPassword">Confirm Password</label>
                <div class="password-field">
                    <input id="confirmPassword" type="password" name="confirmPassword" required minlength="8" autocomplete="new-password" placeholder="Re-enter your new password">
                    ${passwordToggleBtn('confirmPassword', 'confirm password')}
                </div>
                <p class="password-hint password-match-hint" id="passwordMatchHint" hidden></p>
            </div>
            <div class="auth-error" id="passwordError" role="alert"${error ? '' : ' hidden'}>${escapeHtmlBasic(error)}</div>
            <button type="submit" class="btn btn-primary auth-submit">Update password</button>
        </form>
        <p class="auth-footer-link"><a href="/login">Back to Login</a></p>
    </div>
    <script>
    (function () {
        var form = document.getElementById('newPasswordForm');
        var pw = document.getElementById('newPassword');
        var confirm = document.getElementById('confirmPassword');
        var bar = document.getElementById('passwordStrengthBar');
        var hint = document.getElementById('passwordHint');
        var matchHint = document.getElementById('passwordMatchHint');
        var errBox = document.getElementById('passwordError');

        document.querySelectorAll('.password-toggle').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var input = document.getElementById(btn.getAttribute('data-toggle-password'));
                if (!input) return;
                var show = input.type === 'password';
                input.type = show ? 'text' : 'password';
                btn.classList.toggle('is-visible', show);
                btn.setAttribute('aria-pressed', show ? 'true' : 'false');
                btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
            });
        });

        function scorePassword(v) {
            var score = 0;
            if (v.length >= 8) score += 1;
            if (v.length >= 12) score += 1;
            if (/[a-z]/.test(v) && /[A-Z]/.test(v)) score += 1;
            if (/[A-Za-z]/.test(v) && /\\d/.test(v)) score += 1;
            if (/[^A-Za-z0-9]/.test(v)) score += 1;
            return Math.min(score, 5);
        }
        function updateStrength() {
            var v = pw.value || '';
            var s = scorePassword(v);
            var labels = ['', 'Weak', 'Weak', 'Fair', 'Good', 'Strong'];
            var levels = ['', 'is-weak', 'is-weak', 'is-fair', 'is-good', 'is-strong'];
            bar.className = 'password-strength-bar ' + (v ? levels[s] : '');
            bar.style.width = v ? Math.max(12, s * 20) + '%' : '0%';
            hint.textContent = v ? ('Password strength: ' + labels[s]) : 'Use 8+ characters with a mix of letters and numbers.';
            hint.className = 'password-hint' + (v ? (' ' + levels[s]) : '');
        }
        function updateMatch() {
            if (!confirm.value) { matchHint.hidden = true; return; }
            var match = confirm.value === pw.value;
            matchHint.hidden = false;
            matchHint.textContent = match ? 'Passwords match' : 'Passwords do not match yet';
            matchHint.className = 'password-hint password-match-hint ' + (match ? 'is-match' : 'is-mismatch');
        }
        function showError(msg) {
            errBox.textContent = msg || '';
            errBox.hidden = !msg;
        }
        if (pw) pw.addEventListener('input', function () { updateStrength(); updateMatch(); });
        if (confirm) confirm.addEventListener('input', updateMatch);
        if (form) form.addEventListener('submit', function (e) {
            var v = pw.value || '';
            var msg = '';
            if (v.length < 8) msg = 'Password must be at least 8 characters long.';
            else if (!/[A-Za-z]/.test(v) || !/\\d/.test(v)) msg = 'Password must include at least one letter and one number.';
            else if (v !== confirm.value) msg = 'Passwords do not match. Please try again.';
            if (msg) {
                e.preventDefault();
                showError(msg);
                if (v.length < 8 || !/[A-Za-z]/.test(v) || !/\\d/.test(v)) pw.focus(); else confirm.focus();
            } else {
                showError('');
            }
        });
        updateStrength();
    })();
    </script>
</body>
</html>`;
}

// PROFILE STRENGTH - gamified completeness meter (bonus feature)
// Main display photo: explicit main photo, else first album photo.
function mainPhoto(user) {
    if (!user) return null;
    if (user.photo) return user.photo;
    if (Array.isArray(user.photos) && user.photos.length) return user.photos[0];
    return null;
}

// Resolve a stored photo reference (uploaded filename or full placeholder URL) to a usable src.
function photoSrcValue(photo) {
    if (!photo) return '';
    if (/^(https?:)?\/\//i.test(photo) || photo.startsWith('data:') || photo.startsWith('/')) return photo;
    return '/uploads/' + photo;
}
function photoSrc(user) {
    return photoSrcValue(mainPhoto(user));
}

function getProfileStrength(user) {
    const photoCount = (user.photos && user.photos.length) || (user.photo ? 1 : 0);
    const bioLen = (user.bio || '').trim().length;
    const interestCount = String(user.interests || '').split(',').map(s => s.trim()).filter(Boolean).length;
    const checks = [
        { key: 'photo', label: 'Add a profile photo', done: photoCount >= 1 },
        { key: 'photos', label: 'Upload 3+ photos', done: photoCount >= 3 },
        { key: 'bio', label: 'Write a bio (40+ characters)', done: bioLen >= 40 },
        { key: 'interests', label: 'List 3+ interests', done: interestCount >= 3 },
        { key: 'location', label: 'Add your city & country', done: !!(user.location && user.country) },
        { key: 'occupation', label: 'Add your occupation', done: !!(user.occupation || '').trim() },
        { key: 'email', label: 'Verify your email', done: !!user.emailVerified }
    ];
    const doneCount = checks.filter(c => c.done).length;
    const percent = Math.round((doneCount / checks.length) * 100);
    return { percent, doneCount, total: checks.length, checks };
}

function profileStrengthCard(user) {
    const ps = getProfileStrength(user);
    const tips = ps.checks.map(c => `<li class="${c.done ? 'done' : 'todo'}">
        <span class="ps-check" aria-hidden="true">${c.done
            ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>'
            : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/></svg>'}</span>
        ${c.label}</li>`).join('');
    return `
    <div class="profile-strength">
        <div class="ps-head">
            <span class="ps-label">Profile Strength</span>
            <span class="ps-pct">${ps.percent}%</span>
        </div>
        <div class="ps-bar" role="progressbar" aria-valuenow="${ps.percent}" aria-valuemin="0" aria-valuemax="100"><span class="ps-fill" style="width:${ps.percent}%"></span></div>
        <p class="ps-caption">${ps.percent >= 100 ? 'Outstanding! Your profile is complete.' : `Complete ${ps.total - ps.doneCount} more step${(ps.total - ps.doneCount) === 1 ? '' : 's'} to reach 100%.`}</p>
        <ul class="ps-tips">${tips}</ul>
    </div>`;
}

// Dismissible email-verification reminder banner for unverified users.
function verifyBannerHTML(user) {
    if (!user || user.emailVerified) return '';
    const storageKey = 'fymVerifyDismissed_' + user.id;
    return `
    <div class="verify-banner" id="verifyBanner">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 4 6v5.5c0 4.6 3.2 8.3 8 9.5 4.8-1.2 8-4.9 8-9.5V6l-8-3Z"/><path d="m9.2 12 2 2 3.6-3.8"/></svg>
        <p class="verify-banner-text">Please verify your email to secure your account and unlock full trust. <a href="/account/verify-email">Verify now</a></p>
        <button type="button" class="verify-banner-close" aria-label="Dismiss" onclick="(function(){try{localStorage.setItem('${storageKey}','1')}catch(e){}var b=document.getElementById('verifyBanner');if(b)b.style.display='none';})()">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
        </button>
    </div>
    <script>(function(){try{if(localStorage.getItem('${storageKey}')==='1'){var b=document.getElementById('verifyBanner');if(b)b.style.display='none';}}catch(e){}})();</script>`;
}

// Verify a Google Identity Services ID token (JWT, RS256) without extra deps.
// Returns the payload object on success, or null on any failure.
let googleCertsCache = { keys: null, fetchedAt: 0 };
async function getGoogleCerts() {
    const now = Date.now();
    if (googleCertsCache.keys && now - googleCertsCache.fetchedAt < 3600000) return googleCertsCache.keys;
    const resp = await fetch('https://www.googleapis.com/oauth2/v3/certs');
    if (!resp.ok) throw new Error('Unable to fetch Google certs: ' + resp.status);
    const data = await resp.json();
    googleCertsCache = { keys: data.keys || [], fetchedAt: now };
    return googleCertsCache.keys;
}

function b64urlDecode(str) {
    return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

async function verifyGoogleIdToken(credential) {
    if (!GOOGLE_CLIENT_ID || !credential) return null;
    try {
        const parts = String(credential).split('.');
        if (parts.length !== 3) return null;
        const header = JSON.parse(b64urlDecode(parts[0]).toString('utf8'));
        const payload = JSON.parse(b64urlDecode(parts[1]).toString('utf8'));
        if (header.alg !== 'RS256') return null;
        const keys = await getGoogleCerts();
        const jwk = keys.find(k => k.kid === header.kid);
        if (!jwk) return null;
        const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
        const signingInput = parts[0] + '.' + parts[1];
        const signature = b64urlDecode(parts[2]);
        const ok = crypto.createVerify('RSA-SHA256').update(signingInput).verify(publicKey, signature);
        if (!ok) return null;
        const now = Math.floor(Date.now() / 1000);
        const validIss = payload.iss === 'accounts.google.com' || payload.iss === 'https://accounts.google.com';
        if (!validIss) return null;
        if (payload.aud !== GOOGLE_CLIENT_ID) return null;
        if (typeof payload.exp === 'number' && payload.exp < now) return null;
        if (payload.email_verified !== true && payload.email_verified !== 'true') return null;
        if (!payload.email) return null;
        return payload;
    } catch (err) {
        console.error('verifyGoogleIdToken failed:', err.message);
        return null;
    }
}

// ==========================================
// NOTIFICATION SOUND SYSTEM
// ==========================================

// Store notification preferences in memory
const notificationPrefs = new Map();

// Initialize default preferences for a user
function getNotificationPrefs(userId) {
    if (!notificationPrefs.has(userId)) {
        const user = users.find(u => u.id === userId);
        notificationPrefs.set(userId, {
            soundEnabled: true,
            autoStop: user?.gender === 'male',      // males auto-stop
            manualStop: user?.gender === 'female', // females manual stop
            isPlaying: false,
            lastMessageTime: null
        });
    }
    return notificationPrefs.get(userId);
}

// Play notification sound - different behavior for male/female
function triggerNotificationSound(userId) {
    const prefs = getNotificationPrefs(userId);
    const user = users.find(u => u.id === userId);
    
    if (!prefs.soundEnabled) return { played: false, reason: 'disabled' };
    
    prefs.isPlaying = true;
    prefs.lastMessageTime = Date.now();
    
    return {
        played: true,
        autoStop: user?.gender === 'male',
        manualStop: user?.gender === 'female',
        userGender: user?.gender
    };
}

// Stop sound for a user
function stopNotificationSound(userId) {
    const prefs = notificationPrefs.get(userId);
    if (prefs) {
        prefs.isPlaying = false;
    }
}

// ==========================================
// SOCKET.IO HELPERS
// ==========================================

// Emit to specific user
function emitToUser(userId, event, data) {
    const socketId = connectedUsers.get(userId);
    if (socketId) {
        io.to(socketId).emit(event, data);
        return true;
    }
    return false;
}

// Broadcast typing status
function broadcastTyping(senderId, receiverId, isTyping) {
    emitToUser(receiverId, 'typing_indicator', {
        userId: senderId,
        isTyping: isTyping,
        timestamp: new Date()
    });
}

// Broadcast read receipt
function broadcastReadReceipt(messageId, senderId, receiverId) {
    emitToUser(senderId, 'message_read', {
        messageId: messageId,
        readBy: receiverId,
        readAt: new Date()
    });
}

// Send message in real-time
function sendRealtimeMessage(message, receiverId) {
    const result = emitToUser(receiverId, 'new_message', {
        id: message.id || Date.now(),
        from: message.from,
        to: message.to,
        text: message.text,
        type: message.type,
        photoFile: message.photoFile,
        time: message.time,
        censored: message.censored,
        cost: message.cost
    });
    
    // Also trigger notification sound
    if (result) {
        const soundResult = triggerNotificationSound(receiverId);
        emitToUser(receiverId, 'play_notification_sound', soundResult);
    }
    
    return result;
}

// Check if female can see male: either she sent him an automatic chat invite
// and can continue that chat, or he is admin-assigned and messaged her first.
function canFemaleSeeMale(femaleId, maleId) {
    // A profile switched off by the admin is not visible/chat-able
    const male = users.find(u => u.id === maleId);
    if (!male || !isProfileActive(male)) return false;

    const femaleSentInvite = messages.some(m => m.from === femaleId && m.to === maleId && m.isInvite);
    if (femaleSentInvite) return true;

    // Check if admin assigned this male to female AND the match is switched on
    const assignment = adminAssignments.find(a =>
        a.femaleId === femaleId && a.maleId === maleId && isAssignmentActive(a)
    );
    if (!assignment) return false;

    // Check if male sent message to female first
    const maleSentMessage = messages.find(m => m.from === maleId && m.to === femaleId);
    return !!maleSentMessage;
}

// Get females assigned to male (only active matches with active profiles)
function getAssignedFemales(maleId) {
    return adminAssignments
        .filter(a => a.maleId === maleId && isAssignmentActive(a))
        .map(a => users.find(u => u.id === a.femaleId))
        .filter(u => u && isProfileActive(u) && !u.isBlocked);
}

// ==========================================
// STYLES
// ==========================================
const globalStyles = `
    @import url('https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap');
    /* =========================================================
       FindYourMatch — Material Design 3 System
       Palette: Trust Indigo (primary) + Rose (accent)
       Single source of truth. Every legacy class name is
       preserved so all routes keep working.
       ========================================================= */

    /* ---------- Reset ---------- */
    *, *::before, *::after {
        margin: 0;
        padding: 0;
        box-sizing: border-box;
    }

    /* ---------- Design Tokens ---------- */
    :root {
        /* Brand — Trust Indigo */
        --md-primary: #4355b9;
        --md-on-primary: #ffffff;
        --md-primary-dark: #33428f;
        --md-primary-light: #6474d6;
        --md-primary-container: #dee1ff;
        --md-on-primary-container: #0a1152;

        /* Accent — Rose */
        --md-secondary: #b4235a;
        --md-on-secondary: #ffffff;
        --md-secondary-dark: #8f1746;
        --md-secondary-container: #ffd9e4;
        --md-on-secondary-container: #5c0029;
        --md-accent: #e86384;

        /* Surfaces */
        --md-surface: #fcfaff;
        --md-surface-dim: #f4f1fb;
        --md-surface-container: #f1eefb;
        --md-surface-high: #e9e5f6;
        --md-surface-variant: #e4e1f0;
        --md-on-surface: #1b1b22;
        --md-on-surface-variant: #46464f;

        /* Outline */
        --md-outline: #767683;
        --md-outline-variant: #e1deec;

        /* Status */
        --md-success: #1b7f4b;
        --md-success-container: #d7f2e1;
        --md-warning: #946200;
        --md-warning-container: #ffe0a3;
        --md-danger: #c62828;
        --md-danger-container: #ffdad6;
        --md-info: #2563eb;
        --md-info-container: #d9e4ff;

        /* Elevation (MD3 subtle) */
        --md-elev-1: 0 1px 2px rgba(27, 27, 34, 0.08), 0 1px 3px rgba(27, 27, 34, 0.06);
        --md-elev-2: 0 2px 6px rgba(27, 27, 34, 0.10), 0 4px 12px rgba(27, 27, 34, 0.06);
        --md-elev-3: 0 6px 20px rgba(27, 27, 34, 0.14), 0 2px 6px rgba(27, 27, 34, 0.08);

        /* Shape */
        --md-radius-xs: 8px;
        --md-radius-sm: 12px;
        --md-radius-md: 16px;
        --md-radius-lg: 24px;
        --md-radius-xl: 28px;
        --md-radius-full: 999px;

        /* Motion */
        --md-ease: cubic-bezier(0.2, 0, 0, 1);
        --md-dur: 200ms;

        /* Layout contract */
        --nav-h: 68px;
        --bottom-nav-h: 64px;

        /* ==== Legacy aliases (kept so inline styles across all routes still resolve) ==== */
        --primary: var(--md-primary);
        --primary-dark: var(--md-primary-dark);
        --primary-container: var(--md-primary-container);
        --secondary: var(--md-secondary);
        --secondary-container: var(--md-secondary-container);
        --accent: var(--md-accent);
        --success: var(--md-success);
        --warning: var(--md-warning);
        --danger: var(--md-danger);
        --info: var(--md-info);
        --dark: var(--md-on-surface);
        --light: var(--md-surface);
        --gray: var(--md-on-surface-variant);
        --gray-light: var(--md-outline-variant);
        --surface: var(--md-surface);
        --surface-container: var(--md-surface-container);
        --surface-high: var(--md-surface-high);
        --outline: var(--md-outline);
        --text: var(--md-on-surface);
        --text-muted: var(--md-on-surface-variant);
        --shadow-sm: var(--md-elev-1);
        --shadow-md: var(--md-elev-2);
        --shadow-lg: var(--md-elev-3);
        --shadow-glow: 0 4px 18px rgba(67, 85, 185, 0.28);
        --radius-sm: var(--md-radius-sm);
        --radius-md: var(--md-radius-md);
        --radius-lg: var(--md-radius-lg);
        --radius-xl: var(--md-radius-full);
    }

    html {
        scroll-behavior: smooth;
        -webkit-text-size-adjust: 100%;
    }

    body {
        font-family: "Inter", "Segoe UI", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, Roboto, Arial, sans-serif;
        background: var(--md-surface-dim);
        color: var(--md-on-surface);
        line-height: 1.6;
        letter-spacing: 0.005em;
        min-height: 100vh;
        -webkit-font-smoothing: antialiased;
        overflow-x: hidden;
        overflow-wrap: break-word;
        word-wrap: break-word;
    }

    h1, h2, h3, h4, h5 { line-height: 1.2; letter-spacing: -0.02em; color: var(--md-on-surface); overflow-wrap: break-word; word-break: break-word; }
    /* Long unbreakable strings (urls, emails, codes) must never force horizontal scroll */
    p, li, td, th, span, a, label, button, input, select, textarea, .card, .btn { overflow-wrap: anywhere; }
    img, video, iframe, svg, table { max-width: 100%; }
    pre, code { white-space: pre-wrap; overflow-wrap: anywhere; }
    table { display: block; width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
    h1 { font-size: clamp(28px, 4.5vw, 44px); font-weight: 800; }
    h2 { font-size: clamp(22px, 3vw, 28px); font-weight: 750; }
    h3 { font-size: 20px; font-weight: 700; }
    h4 { font-size: 17px; font-weight: 700; }
    p { color: var(--md-on-surface-variant); }
    a { color: var(--md-primary); }

    /* Broken-image graceful fallback */
    img { background: var(--md-surface-variant); }
    img[alt]::before {
        content: attr(alt);
        display: flex; align-items: center; justify-content: center;
        height: 100%; color: var(--md-on-surface-variant); font-size: 13px;
    }

    /* Consistent visible focus for accessibility */
    a:focus-visible, button:focus-visible, input:focus-visible,
    select:focus-visible, textarea:focus-visible, [tabindex]:focus-visible {
        outline: 3px solid rgba(67, 85, 185, 0.45);
        outline-offset: 2px;
        border-radius: 6px;
    }
    a, button, input, select, textarea { -webkit-tap-highlight-color: transparent; }

    /* =========================================================
       Layout primitives
       ========================================================= */
    .container {
        width: 100%;
        max-width: 1240px;
        margin: 0 auto;
        padding: 0 24px;
    }

    .grid { display: grid; gap: 24px; }
    .grid-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .grid-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .grid-4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    .package-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 20px; }

    .icon { display: inline-flex; align-items: center; justify-content: center; }
    .icon svg { width: 20px; height: 20px; display: block; }
    .small { font-size: 13px; }

    /* Page scaffolding utilities */
    .nav-actions { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .nav-user { display: inline-flex; align-items: center; gap: 8px; font-weight: 650; font-size: 14px; color: var(--md-on-surface); white-space: nowrap; }
    .browse-section { padding: 36px 0 8px; }
    .browse-meta { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
    .meta-chip {
        display: inline-flex; align-items: center; gap: 6px; padding: 7px 14px;
        background: var(--md-surface-container); border: 1px solid var(--md-outline-variant);
        border-radius: var(--md-radius-full); font-size: 13px; font-weight: 600; color: var(--md-on-surface-variant);
    }
    @media (max-width: 768px) {
        .nav-actions .desktop-only, .nav-actions .nav-user { display: none; }
    }

    /* =========================================================
       Top App Bar (navbar)
       ========================================================= */
    .navbar {
        position: static;
        height: var(--nav-h);
        background: var(--md-surface);
        border-bottom: 1px solid var(--md-outline-variant);
    }

    .nav-content {
        max-width: 1240px;
        height: var(--nav-h);
        margin: 0 auto;
        padding: 0 24px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
    }

    .navbar .container { padding: 0; max-width: 100%; }
    .navbar .container > .nav-content { max-width: 1240px; margin: 0 auto; padding: 0 24px; }

    .logo {
        display: flex; align-items: center; gap: 11px;
        font-size: 21px; font-weight: 800; letter-spacing: -0.03em;
        color: var(--md-on-surface); text-decoration: none; white-space: nowrap;
    }
    .logo img { height: 34px; width: auto; border-radius: 9px; background: transparent; }

    .brand-mark {
        width: 38px; height: 38px; flex-shrink: 0;
        display: grid; place-items: center;
        color: #fff; border-radius: 12px;
        background: linear-gradient(145deg, var(--md-primary), var(--md-primary-light));
        box-shadow: 0 5px 14px rgba(67, 85, 185, 0.32);
    }
    .brand-mark svg, .icon-button svg { width: 20px; height: 20px; display: block; }
    .dashboard-brand { font-size: 20px; }

    .dashboard-nav-actions {
        display: flex; align-items: center; justify-content: flex-end;
        gap: 8px; min-width: 0;
    }

    /* Generic icon button */
    .icon-button {
        display: inline-grid; place-items: center;
        width: 44px; height: 44px; flex-shrink: 0;
        color: var(--md-on-surface-variant);
        background: transparent; border: 0; border-radius: var(--md-radius-full);
        text-decoration: none; position: relative; cursor: pointer;
        transition: background var(--md-dur) var(--md-ease), color var(--md-dur) var(--md-ease);
    }
    .icon-button:hover { color: var(--md-primary); background: var(--md-primary-container); }

    /* Message + notification icons in the bar */
    .nav-messages {
        position: relative; display: grid; place-items: center;
        width: 44px; height: 44px; border-radius: var(--md-radius-full);
        color: var(--md-on-surface-variant); background: transparent;
        text-decoration: none; transition: background var(--md-dur) var(--md-ease), color var(--md-dur) var(--md-ease);
    }
    .nav-messages:hover { background: var(--md-primary-container); color: var(--md-primary); }
    .nav-messages-icon { display: grid; place-items: center; font-size: 0; }
    .nav-messages-icon svg { width: 22px; height: 22px; stroke: currentColor; }

    .notification-bell {
        position: relative; display: grid; place-items: center;
        width: 44px; height: 44px; border-radius: var(--md-radius-full);
        color: var(--md-on-surface-variant); background: transparent;
        text-decoration: none; font-size: 0;
        transition: background var(--md-dur) var(--md-ease), color var(--md-dur) var(--md-ease);
    }
    .notification-bell:hover { background: var(--md-primary-container); color: var(--md-primary); }
    .notification-bell svg { width: 22px; height: 22px; stroke: currentColor; }

    /* Count badges */
    .notification-count, .nav-messages-badge, .message-badge {
        position: absolute;
        display: flex; align-items: center; justify-content: center;
        min-width: 19px; height: 19px; padding: 0 5px;
        background: var(--md-secondary); color: #fff;
        font-size: 10px; font-weight: 800; line-height: 1;
        border: 2px solid var(--md-surface); border-radius: var(--md-radius-full);
    }
    .notification-count { top: 3px; right: 3px; }
    .nav-messages-badge { top: 3px; right: 3px; }

    /* Static "N new" pill used in section headings */
    .unread-badge {
        display: inline-flex; align-items: center; gap: 5px;
        padding: 5px 12px; border-radius: var(--md-radius-full);
        background: var(--md-secondary-container); color: var(--md-on-secondary-container);
        font-size: 12px; font-weight: 800; line-height: 1.2; white-space: nowrap;
    }

    .coin-pill {
        display: inline-flex; align-items: center; gap: 7px;
        min-height: 40px; padding: 0 14px;
        color: #7a5200; background: var(--md-warning-container);
        border: 1px solid #f0cf8a; border-radius: var(--md-radius-full);
        font-size: 13px; font-weight: 800; white-space: nowrap;
    }
    .coin-pill svg { width: 18px; height: 18px; }
    a.coin-pill { text-decoration: none; cursor: pointer; }

    /* Inline badges */
    .badge, .verified-badge, .badge-verified, .badge-online {
        display: inline-flex; align-items: center; gap: 5px;
        padding: 5px 11px; border-radius: var(--md-radius-full);
        font-size: 12px; font-weight: 700; line-height: 1.2; white-space: nowrap;
        background: var(--md-surface-high); color: var(--md-on-surface-variant);
    }
    .badge-verified, .verified-badge { background: var(--md-info-container); color: #1e40af; }
    .badge-online { background: var(--md-success-container); color: var(--md-success); }
    .badge-pending { background: var(--md-warning-container); color: #6b4700; }
    .avatar svg, .avatar-placeholder svg { width: 26px; height: 26px; }
    .avatar.small svg, .avatar-placeholder.small svg { width: 20px; height: 20px; }

    /* =========================================================
       Mobile bottom navigation (native-app feel)
       ========================================================= */
    .bottom-nav {
        position: static;
        z-index: auto; display: none;
        padding-bottom: env(safe-area-inset-bottom, 0px);
        background: var(--md-surface);
        border-top: 1px solid var(--md-outline-variant);
    }
    .bottom-nav-inner {
        display: flex; align-items: stretch; justify-content: space-around;
        height: var(--bottom-nav-h); max-width: 560px; margin: 0 auto;
    }
    .bottom-nav-item {
        position: relative; flex: 1;
        display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px;
        color: var(--md-on-surface-variant); text-decoration: none;
        font-size: 11px; font-weight: 600; padding: 6px 2px;
        transition: color var(--md-dur) var(--md-ease);
    }
    .bottom-nav-item svg { width: 24px; height: 24px; stroke: currentColor; }
    .bottom-nav-item.active { color: var(--md-primary); }
    .bottom-nav-item.active::before {
        content: ""; position: absolute; top: 4px; left: 50%; transform: translateX(-50%);
        width: 44px; height: 26px; border-radius: var(--md-radius-full);
        background: var(--md-primary-container); z-index: -1;
    }
    .bottom-nav-badge {
        position: absolute; top: 4px; right: calc(50% - 20px);
        display: flex; align-items: center; justify-content: center;
        min-width: 17px; height: 17px; padding: 0 4px;
        background: var(--md-secondary); color: #fff;
        font-size: 9px; font-weight: 800; line-height: 1;
        border: 2px solid var(--md-surface); border-radius: var(--md-radius-full);
    }

    /* =========================================================
       Buttons (MD3)
       ========================================================= */
    .btn {
        display: inline-flex; align-items: center; justify-content: center; gap: 8px;
        min-height: 44px; padding: 0 24px;
        border: 1px solid transparent; border-radius: var(--md-radius-full);
        font-family: inherit; font-size: 15px; font-weight: 650; letter-spacing: 0.01em;
        text-decoration: none; cursor: pointer; white-space: nowrap;
        transition: background var(--md-dur) var(--md-ease), box-shadow var(--md-dur) var(--md-ease),
                    transform var(--md-dur) var(--md-ease), color var(--md-dur) var(--md-ease),
                    border-color var(--md-dur) var(--md-ease);
    }
    .btn svg { width: 18px; height: 18px; flex-shrink: 0; }
    .btn:active { transform: scale(0.97); }

    .btn-primary { background: var(--md-primary); color: var(--md-on-primary); box-shadow: var(--md-elev-1); }
    .btn-primary:hover { background: var(--md-primary-dark); box-shadow: var(--md-elev-2); }

    .btn-secondary { background: var(--md-secondary); color: var(--md-on-secondary); box-shadow: var(--md-elev-1); }
    .btn-secondary:hover { background: var(--md-secondary-dark); box-shadow: var(--md-elev-2); }

    .btn-success { background: var(--md-success); color: #fff; box-shadow: var(--md-elev-1); }
    .btn-success:hover { background: #14653b; box-shadow: var(--md-elev-2); }

    .btn-danger { background: var(--md-danger); color: #fff; box-shadow: var(--md-elev-1); }
    .btn-danger:hover { background: #a31f1f; box-shadow: var(--md-elev-2); }

    .btn-warning { background: var(--md-warning); color: #fff; box-shadow: var(--md-elev-1); }
    .btn-warning:hover { background: #7a5100; }

    .btn-info { background: var(--md-info); color: #fff; box-shadow: var(--md-elev-1); }
    .btn-info:hover { background: #1d4fd0; }

    /* Tonal / outlined */
    .btn-outline {
        background: transparent; color: var(--md-primary);
        border: 1px solid var(--md-outline);
    }
    .btn-outline:hover { background: var(--md-primary-container); border-color: var(--md-primary); }

    .btn-sm { min-height: 38px; padding: 0 16px; font-size: 13px; }
    .btn-sm svg { width: 16px; height: 16px; }
    .btn-lg { min-height: 54px; padding: 0 34px; font-size: 17px; }
    .btn-block { width: 100%; }

    /* Floating action buttons */
    .fab, .floating-action {
        position: fixed; z-index: 900;
        display: grid; place-items: center;
        width: 56px; height: 56px;
        color: #fff; background: var(--md-primary);
        border: 0; border-radius: 18px; cursor: pointer;
        box-shadow: 0 6px 18px rgba(67, 85, 185, 0.34);
        transition: transform var(--md-dur) var(--md-ease), background var(--md-dur) var(--md-ease);
    }
    .fab { bottom: 24px; right: 24px; }
    .floating-action { bottom: 24px; right: 24px; font-size: 0; text-decoration: none; }
    .fab:hover, .floating-action:hover { background: var(--md-primary-dark); transform: translateY(-2px); }
    .floating-action svg { width: 24px; height: 24px; }
    body.has-bottom-nav .fab, body.has-bottom-nav .floating-action { bottom: calc(var(--bottom-nav-h) + 16px + env(safe-area-inset-bottom, 0px)); }

    /* =========================================================
       Cards & surfaces
       ========================================================= */
    .card {
        background: var(--md-surface);
        border: 1px solid var(--md-outline-variant);
        border-radius: var(--md-radius-lg);
        overflow: hidden;
        box-shadow: var(--md-elev-1);
        transition: transform var(--md-dur) var(--md-ease), box-shadow var(--md-dur) var(--md-ease);
    }
    .card:hover { transform: translateY(-4px); box-shadow: var(--md-elev-3); }

    .stats-card {
        background: var(--md-surface);
        padding: 26px; border-radius: var(--md-radius-lg);
        text-align: center; border: 1px solid var(--md-outline-variant);
        box-shadow: var(--md-elev-1);
        transition: transform var(--md-dur) var(--md-ease), box-shadow var(--md-dur) var(--md-ease);
    }
    .stats-card:hover { transform: translateY(-3px); box-shadow: var(--md-elev-2); }

    .stats-number {
        font-size: 40px; font-weight: 800; line-height: 1;
        color: var(--md-primary); margin-bottom: 8px;
    }
    .stats-label { color: var(--md-on-surface-variant); font-size: 14px; font-weight: 600; }

    .stat-icon {
        display: grid; place-items: center; width: 34px; height: 34px;
        color: var(--md-primary); background: var(--md-primary-container);
        border-radius: 11px;
    }
    .stat-icon svg { width: 18px; height: 18px; }

    /* =========================================================
       Forms
       ========================================================= */
    .form-group { margin-bottom: 20px; }
    .form-group label {
        display: block; margin-bottom: 8px;
        font-weight: 600; font-size: 14px; color: var(--md-on-surface);
    }
    .form-group input, .form-group select, .form-group textarea,
    input[type="text"], input[type="number"], input[type="email"],
    input[type="password"], input[type="url"], input[type="tel"],
    input[type="date"], input[type="file"], select, textarea {
        width: 100%; padding: 13px 16px;
        font-family: inherit; font-size: 15px; color: var(--md-on-surface);
        background: var(--md-surface);
        border: 1px solid var(--md-outline); border-radius: var(--md-radius-sm);
        transition: border-color var(--md-dur) var(--md-ease), box-shadow var(--md-dur) var(--md-ease);
    }
    textarea { resize: vertical; min-height: 96px; }
    .form-group input:focus, .form-group select:focus, .form-group textarea:focus,
    input:focus, select:focus, textarea:focus {
        outline: none; border-color: var(--md-primary);
        box-shadow: 0 0 0 3px rgba(67, 85, 185, 0.18);
    }
    input::placeholder, textarea::placeholder { color: #9a9aa6; }
    input[type="file"] {
        padding: 7px 10px; cursor: pointer; font-size: 13.5px; line-height: 1.35;
        min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
    }
    input[type="file"]::file-selector-button {
        -webkit-appearance: none; appearance: none;
        margin: 0 10px 0 0; padding: 8px 14px; min-height: 36px;
        border: 0; border-radius: 999px;
        background: var(--md-primary-container); color: var(--md-primary-dark);
        font: inherit; font-weight: 700; font-size: 13px; line-height: 1.2;
        cursor: pointer; transition: background .15s ease, color .15s ease;
    }
    input[type="file"]:hover::file-selector-button,
    input[type="file"]:focus-visible::file-selector-button {
        background: var(--md-primary); color: #fff;
    }
    .photo-upload-form { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; margin-top: 12px; }
    .photo-upload-form input[type="file"] { flex: 1 1 220px; width: auto; min-width: 0; }
    .photo-upload-form .btn { flex: 0 0 auto; }
    @media (max-width: 480px) {
        .photo-upload-form input[type="file"] { flex-basis: 100%; }
        .photo-upload-form .btn { flex: 1 1 100%; }
    }

    /* Search bar */
    .search-bar { position: relative; margin-bottom: 28px; }
    .search-bar input { padding: 15px 20px 15px 52px; border-radius: var(--md-radius-full); }
    .search-bar svg.search-icon, .search-bar > svg {
        position: absolute; left: 18px; top: 50%; transform: translateY(-50%);
        width: 20px; height: 20px; color: var(--md-on-surface-variant); pointer-events: none;
    }

    /* Filter chips */
    .filter-tags { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 22px; }
    .filter-tag {
        padding: 9px 18px; background: var(--md-surface);
        border: 1px solid var(--md-outline); border-radius: var(--md-radius-full);
        cursor: pointer; font-size: 14px; font-weight: 600; color: var(--md-on-surface-variant);
        transition: all var(--md-dur) var(--md-ease);
    }
    .filter-tag:hover { border-color: var(--md-primary); color: var(--md-primary); }
    .filter-tag.active { background: var(--md-primary); border-color: var(--md-primary); color: #fff; }

    /* Homepage filter bar */
    .filter-bar { padding: 22px; margin-bottom: 28px; }
    .filter-form { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)) auto; gap: 16px; align-items: end; }
    .filter-form .form-group { margin-bottom: 0; }
    .filter-form label { font-size: 13px; color: var(--md-on-surface-variant); }
    .filter-age { display: flex; gap: 10px; }
    .filter-age input { min-width: 0; }
    .filter-actions { display: flex; gap: 10px; align-items: center; }
    @media (max-width: 900px) {
        .filter-form { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .filter-actions { grid-column: 1 / -1; }
    }
    @media (max-width: 560px) {
        .filter-form { grid-template-columns: 1fr; }
        .filter-bar { padding: 18px; }
    }

    /* =========================================================
       Hero
       ========================================================= */
    .hero {
        position: relative; overflow: hidden;
        padding: clamp(56px, 9vw, 110px) 24px;
        display: flex; align-items: center; justify-content: center;
        background:
            radial-gradient(1100px 520px at 82% -8%, rgba(67, 85, 185, 0.16), transparent 62%),
            radial-gradient(760px 460px at 6% 108%, rgba(180, 35, 90, 0.12), transparent 60%),
            linear-gradient(180deg, var(--md-surface), var(--md-surface-dim));
    }
    .hero-content { position: relative; z-index: 2; text-align: center; max-width: 760px; }
    .hero h1 {
        font-size: clamp(34px, 6vw, 60px); font-weight: 800; letter-spacing: -0.03em;
        margin-bottom: 20px; color: var(--md-on-surface);
        background: none; -webkit-text-fill-color: initial;
    }
    .hero h1 .accent { color: var(--md-secondary); }
    .hero p { font-size: clamp(16px, 2.2vw, 20px); color: var(--md-on-surface-variant); margin: 0 auto 34px; max-width: 560px; }
    .hero-actions { display: flex; gap: 14px; justify-content: center; flex-wrap: wrap; }

    .eyebrow {
        margin-bottom: 8px; color: var(--md-primary);
        font-size: 12px; font-weight: 800; letter-spacing: 0.14em; text-transform: uppercase;
    }

    /* =========================================================
       Profile cards (browse + dashboard)
       ========================================================= */
    .profile-card {
        position: relative; border-radius: var(--md-radius-lg); overflow: hidden;
        background: var(--md-surface); border: 1px solid var(--md-outline-variant);
        box-shadow: var(--md-elev-1);
        transition: transform var(--md-dur) var(--md-ease), box-shadow var(--md-dur) var(--md-ease);
    }
    .profile-card:hover { transform: translateY(-5px); box-shadow: var(--md-elev-3); }
    .profile-card-image {
        position: relative; height: 300px; overflow: hidden;
        background: linear-gradient(145deg, var(--md-primary-container), var(--md-secondary-container));
    }
    .profile-card-image img { position: relative; z-index: 1; width: 100%; height: 100%; object-fit: cover; object-position: 50% 18%; transition: transform 400ms var(--md-ease); }
    .profile-card:hover .profile-card-image img { transform: scale(1.05); }
    .profile-card-badge {
        position: absolute; top: 14px; right: 14px;
        background: rgba(255, 255, 255, 0.92); backdrop-filter: blur(8px);
        padding: 6px 13px; border-radius: var(--md-radius-full);
        font-size: 12px; font-weight: 700; display: flex; align-items: center; gap: 6px;
        color: var(--md-on-surface);
    }
    .profile-card-content { padding: 20px; }
    .profile-card h3 { font-size: 20px; margin-bottom: 5px; }
    .profile-card p { color: var(--md-on-surface-variant); font-size: 14px; margin-bottom: 14px; }
    .profile-card-tags { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 18px; }
    .profile-card-tag {
        background: var(--md-surface-container); color: var(--md-on-surface-variant);
        padding: 6px 13px; border-radius: var(--md-radius-full); font-size: 12px; font-weight: 600;
    }

    .profile-fallback { position: absolute; inset: 0; z-index: 0; display: grid; place-items: center; color: var(--md-primary); }
    .profile-fallback svg { width: 58px; height: 58px; opacity: 0.55; }
    .profile-media { position: relative; overflow: hidden; background: linear-gradient(145deg, var(--md-primary-container), var(--md-secondary-container)); }
    .profile-media img { position: relative; z-index: 1; display: block; width: 100%; height: 100%; object-fit: cover; object-position: 50% 18%; }
    .profile-status {
        position: absolute; right: 10px; bottom: 10px; z-index: 2;
        display: inline-flex; align-items: center; gap: 6px; padding: 6px 10px;
        color: #fff; background: rgba(27, 27, 34, 0.7); backdrop-filter: blur(8px);
        border-radius: var(--md-radius-full); font-size: 11px; font-weight: 700;
    }
    .profile-status.online::before { content: ""; width: 7px; height: 7px; background: #4ade80; border-radius: 50%; }
    .profile-location { display: flex; align-items: center; gap: 5px; color: var(--md-on-surface-variant); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .profile-location svg { width: 14px; height: 14px; flex-shrink: 0; }
    .online { color: var(--md-success); }

    /* Profile-card overlays (homepage / browse grids) */
    .card-flag {
        position: absolute; top: 12px; left: 12px; z-index: 2;
        display: inline-flex; align-items: center; gap: 5px;
        padding: 5px 11px; border-radius: var(--md-radius-full);
        font-size: 11px; font-weight: 800; color: #fff; letter-spacing: 0.01em;
        box-shadow: 0 2px 8px rgba(27, 27, 34, 0.22);
    }
    .card-flag svg { width: 13px; height: 13px; }
    .card-flag-cost { background: var(--md-warning); }
    .card-flag-free { background: var(--md-success); }
    .card-flag-verify { position: absolute; top: 12px; right: 12px; left: auto; background: var(--md-info); }
    .card-fav { position: absolute; bottom: 12px; left: 12px; z-index: 2; margin: 0; }
    .card-fav-btn {
        display: grid; place-items: center; width: 42px; height: 42px;
        border: 0; cursor: pointer; border-radius: var(--md-radius-full);
        background: rgba(255, 255, 255, 0.94); color: var(--md-secondary);
        box-shadow: 0 2px 10px rgba(27, 27, 34, 0.25);
        transition: transform var(--md-dur) var(--md-ease), background var(--md-dur) var(--md-ease), color var(--md-dur) var(--md-ease);
    }
    .card-fav-btn:hover { transform: scale(1.08); }
    .card-fav-btn svg { width: 21px; height: 21px; }
    .card-fav-btn.is-fav { background: var(--md-secondary); color: #fff; }

    /* Dashboard-specific profile grid */
    .dashboard-profile-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
    .dashboard-profile-card {
        min-width: 0; cursor: pointer; background: var(--md-surface);
        border: 1px solid var(--md-outline-variant); border-radius: var(--md-radius-md);
        box-shadow: var(--md-elev-1); overflow: hidden;
        transition: transform var(--md-dur) var(--md-ease), box-shadow var(--md-dur) var(--md-ease), border-color var(--md-dur) var(--md-ease);
    }
    .dashboard-profile-card:hover { transform: translateY(-3px); box-shadow: var(--md-elev-3); border-color: #c3caf2; }
    .dashboard-profile-card .profile-media { height: 200px; }
    .dashboard-profile-content { padding: 15px; }
    .dashboard-profile-content h3 { overflow: hidden; margin-bottom: 4px; font-size: 16px; text-overflow: ellipsis; white-space: nowrap; }

    /* =========================================================
       Dashboard layout
       ========================================================= */
    .dashboard-main { padding-top: 32px; padding-bottom: 48px; }
    .dashboard-intro { display: flex; align-items: flex-end; justify-content: space-between; gap: 24px; margin-bottom: 28px; }
    .dashboard-intro h1 { font-size: clamp(26px, 4vw, 40px); }
    .dashboard-intro p { max-width: 580px; margin-top: 8px; color: var(--md-on-surface-variant); font-size: 15px; }

    .dashboard-stat-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; margin-bottom: 32px; }
    .dashboard-stat {
        display: flex; flex-direction: column; min-height: 140px; padding: 20px;
        background: var(--md-surface); border: 1px solid var(--md-outline-variant);
        border-radius: var(--md-radius-md); box-shadow: var(--md-elev-1);
    }
    .dashboard-stat-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; color: var(--md-on-surface-variant); font-size: 13px; font-weight: 650; }
    .dashboard-stat .stats-number { margin: 12px 0 10px; color: var(--md-on-surface); font-size: 30px; }
    .daily-limit-bar { height: 7px; margin-top: auto; background: var(--md-surface-high); border-radius: var(--md-radius-full); overflow: hidden; }
    .daily-limit-fill { height: 100%; background: linear-gradient(90deg, var(--md-primary), var(--md-primary-light)); border-radius: inherit; transition: width 400ms var(--md-ease); }

    .dashboard-columns { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(340px, 0.85fr); align-items: start; gap: 24px; }
    .section-heading { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: 16px; }
    .section-heading h2 { font-size: 21px; }
    .section-heading p { margin-top: 4px; color: var(--md-on-surface-variant); font-size: 13px; }
    .page-title { display: inline-flex; align-items: center; gap: 10px; }
    .page-title svg { width: 24px; height: 24px; color: var(--md-secondary); flex-shrink: 0; }
    .fav-actions { display: flex; gap: 10px; margin-top: 14px; }
    .fav-actions > * { flex: 1; }
    .fav-actions .btn { width: 100%; justify-content: center; }

    .dashboard-inbox {
        max-height: 660px; padding: 18px; overflow-y: auto;
        background: var(--md-surface-container); border: 1px solid var(--md-outline-variant);
        border-radius: var(--md-radius-lg);
    }

    /* =========================================================
       Inbox / conversation list
       ========================================================= */
    .inbox-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 16px; }
    .inbox-item {
        display: flex; align-items: center; gap: 14px;
        padding: 14px; margin-bottom: 10px;
        background: var(--md-surface); border: 1px solid var(--md-outline-variant);
        border-radius: var(--md-radius-md); box-shadow: none; cursor: pointer; text-decoration: none;
        transition: border-color var(--md-dur) var(--md-ease), box-shadow var(--md-dur) var(--md-ease), transform var(--md-dur) var(--md-ease);
    }
    .inbox-item:hover { border-color: #c3caf2; box-shadow: var(--md-elev-2); transform: translateY(-1px); }
    .inbox-item.unread { border-left: 3px solid var(--md-secondary); background: #fff8fb; }
    .inbox-content { min-width: 0; flex: 1; }
    .inbox-name { display: inline-flex; align-items: center; gap: 6px; font-weight: 700; font-size: 15px; color: var(--md-on-surface); }
    .online-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--md-success); display: inline-block; flex-shrink: 0; }
    .verified-badge svg, .badge svg { width: 14px; height: 14px; }
    .inbox-preview { overflow: hidden; color: var(--md-on-surface-variant); font-size: 13px; text-overflow: ellipsis; white-space: nowrap; }
    .inbox-time { font-size: 11px; color: var(--md-on-surface-variant); white-space: nowrap; flex-shrink: 0; }
    .message-icon { display: grid; place-items: center; color: var(--md-primary); }

    .avatar, .avatar-placeholder {
        width: 52px; height: 52px; flex-shrink: 0; border-radius: var(--md-radius-full);
        background: linear-gradient(145deg, var(--md-primary-container), var(--md-secondary-container));
        display: grid; place-items: center; overflow: hidden;
        color: var(--md-primary); font-size: 20px; font-weight: 700;
    }
    .avatar img, .avatar-placeholder img { width: 100%; height: 100%; object-fit: cover; }
    .avatar.small, .avatar-placeholder.small { width: 40px; height: 40px; font-size: 15px; }

    /* =========================================================
       Chat
       ========================================================= */
    .chat-container, .chat-layout {
        display: flex; flex-direction: column;
        min-height: calc(100vh - var(--nav-h));
        background: var(--md-surface-dim);
    }
    .chat-messages { flex: 1; padding: 20px 16px; display: flex; flex-direction: column; gap: 10px; }
    .chat-input, .chat-input-area, .chat-input-container {
        background: var(--md-surface); border-top: 1px solid var(--md-outline-variant);
        padding: 8px 12px; padding-bottom: calc(8px + env(safe-area-inset-bottom, 0px));
    }
    /* Each message is a row: bubble/content on top, meta (time + ticks) beneath it. */
    .msg-row { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; max-width: 76%; min-width: 0; }
    .msg-row.sent { align-items: flex-end; margin-left: auto; }
    .msg-row.received { align-items: flex-start; }
    .message-bubble {
        max-width: 100%; padding: 10px 14px; border-radius: var(--md-radius-lg);
        box-shadow: var(--md-elev-1); position: relative; word-wrap: break-word; font-size: 15px; min-width: 0;
    }
    .message-bubble.sent { background: var(--md-primary); color: #fff; border-bottom-right-radius: 6px; }
    .message-bubble.received { background: var(--md-surface); color: var(--md-on-surface); border: 1px solid var(--md-outline-variant); border-bottom-left-radius: 6px; }
    .message-bubble.photo-bubble,
    .message-bubble.photo-bubble.sent,
    .message-bubble.photo-bubble.received {
        padding: 0; border: 0; background: transparent; box-shadow: none; border-radius: 0;
        max-width: 100%; overflow: visible;
    }
    .photo-message-frame {
        display: inline-block; max-width: 100%; padding: 0; border: 0; line-height: 0;
        border-radius: 18px; overflow: hidden; background: #f4eef0;
        box-shadow: 0 3px 12px rgba(35, 24, 30, 0.12);
    }

    /* Chat page scaffolding */
    .chat-inner { width: 100%; max-width: 820px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; align-items: flex-start; }
    .chat-inner .chat-safety { flex-shrink: 0; align-self: stretch; }
    .chat-inner .empty-state { align-self: stretch; }
    .chat-safety {
        display: flex; align-items: center; gap: 10px; justify-content: center;
        padding: 12px 16px; margin-bottom: 0; text-align: center;
        background: var(--md-warning-container); border: 1px solid #edcd85;
        border-radius: var(--md-radius-md); color: #6b4700; font-size: 13px; font-weight: 550;
    }
    .chat-safety svg { width: 18px; height: 18px; flex-shrink: 0; }
    .msg-photo {
        max-width: min(260px, 68vw); max-height: min(340px, 52vh);
        width: auto; height: auto; object-fit: contain;
        border-radius: 18px; display: block; cursor: pointer;
        background: var(--md-surface-variant);
    }
    .msg-meta {
        display: flex; align-items: center; justify-content: flex-end; gap: 5px;
        margin: 0; padding: 0 4px; font-size: 11px; line-height: 1.25;
        color: var(--md-on-surface-variant); opacity: 0.85;
    }
    .msg-row.sent .msg-meta { justify-content: flex-end; }
    .msg-row.received .msg-meta { justify-content: flex-start; }
    .msg-meta svg { width: 13px; height: 13px; }
    .msg-text { margin: 0; line-height: 1.55; color: inherit; white-space: pre-wrap; }
    .msg-ticks { flex-shrink: 0; }
    .msg-cost { font-weight: 700; }
    .msg-photo.msg-photo-fallback {
        display: grid; place-items: center; color: var(--md-on-surface-variant);
        background: var(--md-surface-variant); width: min(200px, 68vw); height: min(200px, 68vw);
        cursor: default; object-fit: initial;
    }
    .msg-photo-fallback svg { width: 32px; height: 32px; }
    .msg-censored {
        display: flex; align-items: center; gap: 7px; margin-bottom: 9px; padding: 8px 10px;
        border-radius: var(--md-radius-sm); font-size: 12px; font-weight: 600;
        background: rgba(255, 193, 7, 0.18); border: 1px dashed rgba(180, 130, 0, 0.5); color: #6b4700;
    }
    .message-bubble.sent .msg-censored { background: rgba(255, 255, 255, 0.18); border-color: rgba(255, 255, 255, 0.5); color: #fff; }
    .msg-censored svg { width: 15px; height: 15px; flex-shrink: 0; }

    /* Navbar partner identity */
    .chat-partner { display: flex; align-items: center; gap: 12px; min-width: 0; }
    .chat-page .chat-partner { flex: 1; }
    .chat-partner .avatar { width: 42px; height: 42px; }
    .chat-partner-meta { display: flex; flex-direction: column; min-width: 0; }
    .chat-partner-name { font-weight: 700; font-size: 15px; color: var(--md-on-surface); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .chat-partner-status { display: flex; align-items: center; gap: 5px; font-size: 12px; color: var(--md-on-surface-variant); }
    .chat-partner-status.online { color: var(--md-success); }

    /* Input area (normal flex child — never overlaps messages) */
    .chat-input-area { flex-shrink: 0; }
    .chat-input-container { width: 100%; max-width: 820px; margin: 0 auto; }
    .chat-photo-btn {
        display: flex; align-items: center; justify-content: space-between; gap: 12px;
        width: 100%; padding: 8px 12px; margin-bottom: 8px; cursor: pointer;
        background: var(--md-info-container); border: 1px solid #b3c8ff;
        border-radius: var(--md-radius-md); color: #1e40af; font-weight: 650; font-size: 13px;
    }
    .chat-photo-btn.is-warn { background: var(--md-warning-container); border-color: #edcd85; color: #6b4700; }
    .chat-photo-btn .photo-label { display: flex; align-items: center; gap: 10px; }
    form.chat-photo-btn { padding: 0; }
    form.chat-photo-btn .photo-label { min-height: 44px; padding: 8px 12px; flex: 1; cursor: pointer; touch-action: manipulation; -webkit-tap-highlight-color: transparent; }
    form.chat-photo-btn .chat-photo-cost { padding-right: 12px; flex: 0 0 auto; }
    .chat-photo-btn svg { width: 20px; height: 20px; }
    .chat-photo-actions { display: flex; flex-direction: column; }
    .chat-album-open { font-family: inherit; text-align: left; cursor: pointer; }
    .chat-photo-locked {
        display: flex; align-items: center; gap: 8px; padding: 6px 8px; margin: 0;
        border-radius: 10px; background: var(--md-surface-high, #f3edef);
        color: var(--md-on-surface-variant); font-size: 11.5px; line-height: 1.3;
    }
    .chat-photo-locked svg { width: 16px; height: 16px; flex: 0 0 auto; }

    /* Private album picker inside chat */
    .chat-album-modal {
        display: none; position: fixed; inset: 0; z-index: 2500;
        align-items: center; justify-content: center;
        padding: max(16px, env(safe-area-inset-top, 0px)) max(16px, env(safe-area-inset-right, 0px)) max(16px, env(safe-area-inset-bottom, 0px)) max(16px, env(safe-area-inset-left, 0px));
        background: rgba(20, 12, 16, 0.62);
    }
    .chat-album-card {
        width: min(520px, 100%); max-height: min(80dvh, 680px); overflow-y: auto;
        background: var(--md-surface, #fff); border-radius: var(--md-radius-lg, 20px);
        padding: 18px; box-shadow: 0 18px 48px rgba(0, 0, 0, 0.28);
        -webkit-overflow-scrolling: touch;
    }
    .chat-album-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
    .chat-album-head h3 { margin: 0 0 4px; font-size: 17px; }
    .chat-album-head p { margin: 0; color: var(--md-on-surface-variant); font-size: 13px; }
    .chat-album-close { flex: 0 0 auto; display: grid; place-items: center; width: 44px; height: 44px; border: 0; border-radius: 50%; background: var(--md-surface-high, #f3edef); color: var(--md-on-surface); cursor: pointer; }
    .chat-album-close svg { width: 20px; height: 20px; }
    .chat-album-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
    .chat-album-photo {
        position: relative; display: block; width: 100%; aspect-ratio: 1; padding: 0;
        border: 2px solid transparent; border-radius: 12px; overflow: hidden;
        background: var(--md-surface-high, #f3edef); cursor: pointer;
        touch-action: manipulation; -webkit-tap-highlight-color: transparent;
    }
    .chat-album-photo:active, .chat-album-photo:focus-visible { border-color: var(--md-primary); outline: none; }
    .chat-album-photo img { width: 100%; height: 100%; object-fit: cover; display: block; }
    @media (max-width: 380px) {
        .chat-album-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    .chat-photo-cost { font-size: 13px; font-weight: 700; display: inline-flex; align-items: center; gap: 4px; }
    .chat-photo-cost svg { width: 15px; height: 15px; }
    .chat-photo-cost.is-free { color: var(--md-success); }
    .chat-photo-cost.is-paid { color: #b26a00; }
    /* Standard single-row chat composer: photo tools, message field, send icon */
    .chat-send-row { display: none; }
    .chat-composer { width: 100%; min-width: 0; }
    .chat-composer-box {
        display: flex; align-items: flex-end; gap: 4px;
        border: 1px solid #eadde0; border-radius: 26px;
        background: #f6f2f4;
        padding: 5px; min-width: 0;
        transition: border-color .15s ease, box-shadow .15s ease, background .15s ease;
    }
    .chat-composer-box:focus-within {
        border-color: var(--md-primary); background: var(--md-surface);
        box-shadow: 0 0 0 3px rgba(232, 70, 95, 0.12);
    }
    .chat-input-container > .chat-composer { width: 100%; }
    .chat-input-area .chat-photo-locked { margin: 0 0 8px; }
    .chat-composer-tools {
        display: flex; align-items: center; gap: 2px;
        flex: 0 0 auto; min-width: 0;
    }
    .chat-composer-field {
        position: relative; flex: 1 1 auto; min-width: 0;
        display: flex; align-items: flex-end;
    }
    .chat-send-input {
        width: 100%; min-width: 0; padding: 10px 4px;
        border: 0; border-radius: 0;
        font-family: inherit; font-size: 16px; line-height: 1.4;
        background: transparent; color: var(--md-on-surface);
    }
    textarea.chat-send-input {
        resize: none; min-height: 44px; max-height: 96px;
        overflow-y: auto;
    }
    .chat-send-input::placeholder { color: var(--md-on-surface-variant); opacity: .72; }
    .chat-send-input:focus { outline: none; border-color: transparent; box-shadow: none; }
    .chat-photo-upload-form { display: inline-flex; align-items: center; margin: 0; }
    .chat-tool-btn {
        position: relative; display: inline-flex; align-items: center; justify-content: center;
        width: 44px; height: 44px; min-width: 44px; min-height: 44px; padding: 0;
        border: 0; border-radius: 50%; background: transparent;
        color: var(--md-primary); cursor: pointer; font-family: inherit;
        touch-action: manipulation; -webkit-tap-highlight-color: transparent;
        transition: background .15s ease, transform .15s ease;
    }
    .chat-tool-btn:hover, .chat-tool-btn:focus-visible { background: rgba(232, 70, 95, .1); outline: none; }
    .chat-tool-btn:active { transform: scale(.94); }
    .chat-tool-btn svg { width: 22px; height: 22px; }
    .chat-tool-badge {
        position: absolute; top: 2px; right: 2px; min-width: 17px; height: 17px; padding: 0 4px;
        border-radius: 999px; background: var(--md-primary); color: #fff;
        font-size: 10px; font-weight: 800; line-height: 1; display: grid; place-items: center;
        box-shadow: 0 0 0 2px #f6f2f4;
    }
    .chat-tool-note {
        display: inline-flex; align-items: center; gap: 3px; min-width: 0;
        font-size: 11px; font-weight: 700; white-space: nowrap;
        overflow: hidden; text-overflow: ellipsis;
    }
    .chat-tool-note svg { width: 12px; height: 12px; flex: 0 0 auto; }
    .chat-tool-note.is-free { color: var(--md-success); }
    .chat-tool-note.is-paid { color: #b26a00; }
    .chat-char-count {
        position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
        overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
    }
    .chat-send-btn {
        flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center;
        width: 44px; height: 44px; min-width: 44px; min-height: 44px;
        padding: 0; border-radius: 50%;
        transition: opacity .15s ease, transform .15s ease;
    }
    .chat-send-btn span { display: none; }
    .chat-send-btn svg { width: 19px; height: 19px; flex: 0 0 auto; }
    .chat-send-btn:disabled { opacity: .45; cursor: default; }
    .chat-send-btn:not(:disabled):active { transform: scale(.94); }
    @media (max-width: 768px) {
        .chat-partner-status .last-seen { display: none; }
        .msg-photo { max-width: min(220px, 68vw); }
    }

    /* Chat is a fixed app shell: the partner header stays pinned at the top,
       only the message list scrolls, and the composer stays at the bottom. */
    html:has(body.chat-page) { height: 100%; overflow: hidden; }
    body.chat-page {
        display: flex;
        flex-direction: column;
        height: 100vh;
        height: 100dvh;
        max-height: 100vh;
        max-height: 100dvh;
        overflow: hidden;
        padding-top: 0;
        padding-bottom: 0;
        overscroll-behavior: none;
    }
    body.chat-page .navbar {
        flex: 0 0 auto;
        position: relative;
        top: auto;
        height: calc(var(--nav-h) + env(safe-area-inset-top, 0px));
        padding-top: env(safe-area-inset-top, 0px);
    }
    body.chat-page .chat-layout {
        flex: 1 1 auto;
        min-height: 0;
        height: auto;
        max-height: none;
        overflow: hidden;
    }
    body.chat-page .chat-messages {
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        overscroll-behavior: contain;
        -webkit-overflow-scrolling: touch;
    }
    body.chat-page .chat-input-area { flex: 0 0 auto; }

    /* =========================================================
       Alerts & notices
       ========================================================= */
    .alert {
        padding: 16px 20px; border-radius: var(--md-radius-md); margin-bottom: 20px;
        display: flex; align-items: center; gap: 14px; font-weight: 550; font-size: 14px;
        border: 1px solid transparent;
    }
    .alert svg { width: 22px; height: 22px; flex-shrink: 0; }
    .alert-danger { background: var(--md-danger-container); border-color: #f3b6b0; color: #8c1d18; }
    .alert-warning { background: var(--md-warning-container); border-color: #edcd85; color: #6b4700; }
    .alert-success { background: var(--md-success-container); border-color: #a5dcbb; color: #145c37; }
    .alert-info { background: var(--md-info-container); border-color: #b3c8ff; color: #1e40af; }
    .minimum-notice {
        padding: 14px 18px; border-radius: var(--md-radius-md); margin-bottom: 20px;
        background: var(--md-warning-container); color: #6b4700; font-size: 14px; font-weight: 600;
        border: 1px solid #edcd85;
    }

    /* =========================================================
       Photo gallery
       ========================================================= */
    .photo-gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 14px; margin: 22px 0; }
    .photo-item { position: relative; aspect-ratio: 1; border-radius: var(--md-radius-md); overflow: hidden; cursor: pointer; box-shadow: var(--md-elev-1); transition: transform var(--md-dur) var(--md-ease), box-shadow var(--md-dur) var(--md-ease); }
    .photo-item:hover { transform: scale(1.03); box-shadow: var(--md-elev-2); }
    .photo-item img { width: 100%; height: 100%; object-fit: cover; object-position: 50% 18%; }
    .photo-item-fallback { width: 100%; height: 100%; display: grid; place-items: center; background: var(--md-surface-variant); color: var(--md-on-surface-variant); }
    .detail-card .photo-gallery { margin: 0; }
    .remove-btn {
        position: absolute; top: 8px; right: 8px; width: 32px; height: 32px;
        display: grid; place-items: center; border: 0; cursor: pointer;
        background: rgba(198, 40, 40, 0.92); color: #fff; border-radius: var(--md-radius-full);
        opacity: 0; transition: opacity var(--md-dur) var(--md-ease);
    }
    .photo-item:hover .remove-btn { opacity: 1; }

    /* =========================================================
       Empty state & skeleton
       ========================================================= */
    .empty-state { text-align: center; padding: 64px 24px; }
    .empty-state-icon { display: grid; place-items: center; margin: 0 auto 20px; color: var(--md-outline); opacity: 0.7; }
    .empty-state-icon svg { width: 60px; height: 60px; }
    .empty-state h3 { color: var(--md-on-surface); margin-bottom: 10px; font-size: 22px; }
    .empty-state p { color: var(--md-on-surface-variant); max-width: 420px; margin: 0 auto; }

    @keyframes shimmer { 0% { background-position: -800px 0; } 100% { background-position: 800px 0; } }
    .skeleton { background: linear-gradient(90deg, var(--md-surface-container) 25%, var(--md-surface-high) 50%, var(--md-surface-container) 75%); background-size: 800px 100%; animation: shimmer 1.6s infinite; border-radius: var(--md-radius-sm); }

    /* =========================================================
       Footer
       ========================================================= */
    .site-footer {
        margin-top: 56px; background: #171722; color: #e7e7ef;
        padding: 44px 0 28px;
    }
    .site-footer a { color: #c3caf2; text-decoration: none; }
    .site-footer a:hover { text-decoration: underline; }
    .footer-grid { display: flex; justify-content: space-between; align-items: flex-start; flex-wrap: wrap; gap: 28px; }
    .footer-brand { display: flex; align-items: center; gap: 11px; font-size: 20px; font-weight: 800; color: #fff; margin-bottom: 10px; }
    .footer-tag { color: #9a9ab0; font-size: 14px; }
    .footer-col h4 { color: #fff; font-size: 15px; margin-bottom: 12px; }
    .footer-col a, .footer-col p { display: flex; align-items: center; gap: 8px; color: #b7b7c9; font-size: 14px; margin-bottom: 9px; }
    .footer-col svg { width: 17px; height: 17px; flex-shrink: 0; }
    .footer-bottom { border-top: 1px solid #2c2c3a; margin-top: 32px; padding-top: 20px; text-align: center; color: #84849a; font-size: 13px; }

    /* =========================================================
       Scrollbar
       ========================================================= */
    ::-webkit-scrollbar { width: 10px; height: 10px; }
    ::-webkit-scrollbar-track { background: var(--md-surface-container); }
    ::-webkit-scrollbar-thumb { background: #c3c3d4; border-radius: var(--md-radius-full); border: 2px solid var(--md-surface-container); }
    ::-webkit-scrollbar-thumb:hover { background: var(--md-outline); }

    /* =========================================================
       Responsive — tablet
       ========================================================= */
    @media (max-width: 1120px) {
        .dashboard-columns { grid-template-columns: minmax(0, 1.1fr) minmax(300px, 0.9fr); }
        .dashboard-profile-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .grid-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }

    @media (max-width: 900px) {
        .grid-3 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .dashboard-columns { grid-template-columns: 1fr; }
        .dashboard-inbox { max-height: none; }
    }

    /* =========================================================
       Responsive — mobile (native-app feel)
       ========================================================= */
    @media (max-width: 768px) {
        :root { --nav-h: 60px; }

        /* Show the bottom navigation, hide crowded desktop nav links */
        .bottom-nav { display: block; }
        .nav-content { padding: 0 14px; gap: 8px; }
        .dashboard-nav-actions .btn-outline,
        .dashboard-nav-actions .btn-danger { display: none; }
        .dashboard-nav-actions .coin-pill { display: none; }
        .dashboard-nav-actions .desktop-only { display: none; }
        .logo { font-size: 18px; gap: 8px; }
        .brand-mark { width: 32px; height: 32px; border-radius: 10px; }

        .container { padding: 0 16px; }
        .grid, .grid-2, .grid-3, .grid-4 { gap: 16px; }
        .grid-2, .grid-3, .grid-4 { grid-template-columns: 1fr; }
        .dashboard-profile-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
        .dashboard-profile-card .profile-media { height: auto; aspect-ratio: 3 / 4; }
        .dashboard-stat-grid { grid-template-columns: 1fr; gap: 10px; }
        .dashboard-stat { min-height: 0; flex-direction: row; align-items: center; justify-content: space-between; gap: 12px; padding: 16px; }
        .dashboard-stat .daily-limit-bar { display: none; }
        .dashboard-stat .stats-number { margin: 0; font-size: 26px; }
        .dashboard-intro { flex-direction: column; align-items: flex-start; gap: 16px; }
        .dashboard-main { padding-top: 22px; }

        .hero { padding: 44px 18px 56px; }
        .profile-card-image { height: auto; aspect-ratio: 3 / 4; }

        .btn { width: auto; }
        .section-heading { flex-direction: column; align-items: flex-start; gap: 12px; }

        .alert { flex-direction: row; align-items: flex-start; font-size: 13px; }

        .chat-container, .chat-layout { min-height: calc(100vh - var(--nav-h)); }
        .msg-row { max-width: 86%; }

        .fab, .floating-action { width: 52px; height: 52px; right: 16px; }
        body.has-bottom-nav .fab, body.has-bottom-nav .floating-action { display: none; }
    }

    @media (max-width: 480px) {
        .dashboard-profile-grid { grid-template-columns: 1fr; }
        .stats-number { font-size: 32px; }
        .footer-grid { flex-direction: column; gap: 24px; }
    }

    /* Larger screens */
    @media (min-width: 1400px) {
        .container, .nav-content { max-width: 1320px; }
    }

    /* Touch devices: always-visible affordances, comfortable targets */
    @media (hover: none) and (pointer: coarse) {
        .btn, .icon-button, .nav-messages, .notification-bell { min-height: 44px; min-width: 44px; }
        .photo-item .remove-btn { opacity: 1; }
        .card:hover, .profile-card:hover, .inbox-item:hover, .dashboard-profile-card:hover { transform: none; }
    }

    /* Reduced motion */
    @media (prefers-reduced-motion: reduce) {
        *, *::before, *::after {
            scroll-behavior: auto !important;
            transition-duration: 0.01ms !important;
            animation-duration: 0.01ms !important;
        }
    }

    /* =========================================================
       Auth & standalone pages (login / register / welcome)
       ========================================================= */
    body.auth-page {
        padding-top: 0;
        min-height: 100vh;
        display: flex; align-items: center; justify-content: center;
        padding: 40px 20px;
        background:
            radial-gradient(1200px 600px at 15% -10%, rgba(180, 35, 90, 0.35), transparent 60%),
            radial-gradient(1000px 700px at 110% 110%, rgba(67, 85, 185, 0.45), transparent 55%),
            linear-gradient(160deg, #2a2f55 0%, #1b1f3a 100%);
    }
    .auth-card {
        width: 100%; background: var(--md-surface);
        border-radius: var(--md-radius-xl); box-shadow: var(--md-elev-3);
        padding: 40px; border: 1px solid rgba(255, 255, 255, 0.06);
    }
    .auth-card.narrow { max-width: 440px; }
    .auth-card.wide { max-width: 720px; }
    .auth-brand { display: flex; align-items: center; justify-content: center; gap: 10px; margin-bottom: 8px; }
    .auth-brand .brand-mark { width: 40px; height: 40px; }
    .auth-brand-name { font-size: 22px; font-weight: 800; letter-spacing: -0.03em; color: var(--md-primary); }
    .auth-title { text-align: center; font-size: 26px; font-weight: 800; letter-spacing: -0.02em; margin: 6px 0 8px; color: var(--md-on-surface); }
    .auth-subtitle { text-align: center; color: var(--md-on-surface-variant); font-size: 14px; margin: 0 0 28px; }
    .auth-footer-link { text-align: center; margin-top: 24px; color: var(--md-on-surface-variant); font-size: 14px; }
    .auth-footer-link a { color: var(--md-primary); font-weight: 700; text-decoration: none; }
    .auth-footer-link a:hover { text-decoration: underline; }
    /* Keep inline support/auth links comfortably tappable on phones. */
    .auth-footer-link a,
    .google-auth-note a,
    .support-contact-strip a {
        display: inline-flex; align-items: center; min-height: 44px;
        padding: 0 4px; margin: 0 -4px; vertical-align: middle;
    }
    .auth-submit { width: 100%; margin-top: 8px; padding: 16px; font-size: 16px; }

    .photo-drop {
        background: var(--md-surface-dim); border: 2px dashed var(--md-outline);
        border-radius: var(--md-radius-md); padding: 28px 20px; text-align: center;
    }
    .photo-drop-label {
        display: inline-flex; align-items: center; gap: 8px; cursor: pointer;
        padding: 12px 24px; background: var(--md-primary); color: #fff;
        border-radius: var(--md-radius-full); font-weight: 650; font-size: 14px;
        transition: background var(--md-dur) var(--md-ease), transform var(--md-dur) var(--md-ease);
    }
    .photo-drop-label:hover { background: var(--md-primary-dark); transform: translateY(-1px); }
    .photo-drop-label svg { width: 18px; height: 18px; }
    .photo-drop-hint { font-size: 13px; color: var(--md-on-surface-variant); margin: 14px 0 0; }
    .photo-preview-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(96px, 1fr)); gap: 10px; margin-top: 18px; }
    .photo-preview-grid > div { aspect-ratio: 1; border-radius: var(--md-radius-sm); overflow: hidden; box-shadow: var(--md-elev-1); }
    .photo-preview-grid img { width: 100%; height: 100%; object-fit: cover; }

    .gender-note { font-size: 13px; margin-top: 6px; min-height: 18px; color: var(--md-on-surface-variant); }
    .gender-note.is-info { color: var(--md-primary); font-weight: 600; }
    .gender-note.is-success { color: var(--md-success); font-weight: 600; }

    .auth-success-icon {
        width: 92px; height: 92px; margin: 0 auto 22px; border-radius: 50%;
        display: grid; place-items: center; color: #fff;
        background: linear-gradient(135deg, var(--md-success), #2e9e5b);
        box-shadow: var(--md-elev-2);
    }
    .auth-success-icon svg { width: 46px; height: 46px; }
    .auth-info-box { padding: 22px; border-radius: var(--md-radius-md); margin: 22px 0; text-align: left; }
    .auth-info-box.is-info { background: var(--md-info-container); border: 1px solid #b3c8ff; }
    .auth-info-box.is-success { background: var(--md-success-container); border: 1px solid #a5dcbb; }
    .auth-info-box .box-title { display: flex; align-items: center; gap: 8px; font-weight: 750; margin-bottom: 12px; font-size: 15px; }
    .auth-info-box.is-info .box-title { color: #1e40af; }
    .auth-info-box.is-success .box-title { color: #145c37; }
    .auth-info-box .box-title svg { width: 20px; height: 20px; }
    .auth-list { margin: 0; padding-left: 20px; color: var(--md-on-surface-variant); font-size: 14px; line-height: 1.9; }
    .auth-info-box p { color: var(--md-on-surface-variant); font-size: 14px; margin: 0; }
    @media (max-width: 600px) {
        body.auth-page { padding: 24px 14px; }
        .auth-card { padding: 26px 20px; border-radius: var(--md-radius-lg); }
        .auth-title { font-size: 23px; }
    }

    /* =========================================================
       Standalone / access-denied screens
       ========================================================= */
    .standalone-center { min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 40px 20px; }
    .standalone-card { text-align: center; max-width: 460px; width: 100%; }
    .standalone-icon {
        width: 92px; height: 92px; border-radius: 50%; display: grid; place-items: center;
        margin: 0 auto 22px; background: var(--md-primary-container); color: var(--md-primary);
    }
    .standalone-icon svg { width: 44px; height: 44px; }
    .standalone-icon.is-warn { background: var(--md-warning-container); color: #b26a00; }
    .standalone-card h2 { font-size: 24px; font-weight: 800; margin: 0 0 10px; color: var(--md-on-surface); }
    .standalone-card p { color: var(--md-on-surface-variant); margin: 0 0 24px; line-height: 1.6; }
    .standalone-actions { display: flex; gap: 12px; justify-content: center; flex-wrap: wrap; }

    /* =========================================================
       Profile detail
       ========================================================= */
    .profile-shell { max-width: 880px; margin: 0 auto; padding: 32px 20px 56px; }
    .profile-hero {
        position: relative; text-align: center; overflow: hidden;
        padding: 48px 26px 40px; margin-bottom: 22px; color: #fff;
        border-radius: var(--md-radius-xl); box-shadow: var(--md-elev-2);
        background: linear-gradient(135deg, var(--md-primary) 0%, var(--md-secondary) 100%);
    }
    .profile-hero .verified-flag {
        position: absolute; top: 16px; right: 16px; display: inline-flex; align-items: center; gap: 5px;
        background: rgba(255, 255, 255, 0.95); color: var(--md-primary);
        padding: 7px 14px; border-radius: var(--md-radius-full); font-weight: 700; font-size: 13px;
    }
    .profile-hero .verified-flag svg { width: 15px; height: 15px; }
    .profile-avatar {
        width: 104px; height: 104px; border-radius: 50%; overflow: hidden;
        border: 3px solid rgba(255, 255, 255, 0.9); margin: 0 auto 14px;
        background: rgba(255, 255, 255, 0.18); display: grid; place-items: center;
    }
    .profile-avatar img { width: 100%; height: 100%; object-fit: cover; object-position: 50% 22%; }
    .profile-avatar svg { width: 46px; height: 46px; color: #fff; opacity: 0.92; }
    .profile-hero h1 { font-size: 30px; font-weight: 800; letter-spacing: -0.02em; margin: 0 0 10px; color: #fff; }
    .profile-hero-loc, .profile-hero-occ { display: inline-flex; align-items: center; gap: 7px; }
    .profile-hero-loc { font-size: 17px; opacity: 0.96; }
    .profile-hero-occ { font-size: 15px; opacity: 0.9; margin-top: 8px; }
    .profile-hero-loc svg, .profile-hero-occ svg { width: 18px; height: 18px; }
    .presence-pill {
        display: inline-flex; align-items: center; gap: 7px; margin-top: 18px;
        padding: 8px 16px; border-radius: var(--md-radius-full); font-size: 14px; font-weight: 650;
    }
    .presence-pill.online { background: var(--md-success); color: #fff; }
    .presence-pill.offline { background: rgba(255, 255, 255, 0.22); color: #fff; }
    .presence-pill .online-dot { background: #fff; }

    .detail-card {
        background: var(--md-surface); border: 1px solid var(--md-outline-variant);
        border-radius: var(--md-radius-lg); padding: 26px; margin-bottom: 18px; box-shadow: var(--md-elev-1);
    }
    .detail-title { display: flex; align-items: center; gap: 9px; font-size: 18px; font-weight: 750; color: var(--md-primary); margin: 0 0 16px; }
    .detail-title svg { width: 20px; height: 20px; }
    .about-text { color: var(--md-on-surface-variant); line-height: 1.75; font-size: 15.5px; margin: 0; }
    .detail-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
    .detail-item { padding: 14px 16px; background: var(--md-surface-dim); border: 1px solid var(--md-outline-variant); border-radius: var(--md-radius-md); }
    .detail-item .label, .chips-label { display: block; font-size: 11px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--md-on-surface-variant); font-weight: 700; margin-bottom: 5px; }
    .detail-item .value { font-weight: 700; font-size: 16px; color: var(--md-on-surface); margin: 0; }
    .chips-label { margin: 22px 0 10px; }
    .interest-chips { display: flex; flex-wrap: wrap; gap: 9px; }
    .interest-chip { background: var(--md-primary-container); color: var(--md-primary-dark); padding: 7px 15px; border-radius: var(--md-radius-full); font-size: 13.5px; font-weight: 650; }

    .profile-actions { display: flex; gap: 14px; align-items: stretch; }
    .profile-actions > .btn { flex: 1; justify-content: center; }
    .fav-btn { flex: 0 0 auto; width: 54px; display: grid; place-items: center; padding: 0; }
    .fav-btn svg { width: 22px; height: 22px; }
    .wait-notice { background: var(--md-warning-container); border: 1px solid #edcd85; color: #6b4700; padding: 22px; border-radius: var(--md-radius-lg); text-align: center; font-weight: 550; line-height: 1.6; }
    .report-btn { width: 100%; color: var(--md-error); border-color: var(--md-error); }
    .report-btn:hover { background: var(--md-error); color: #fff; }
    .detail-divider { margin: 20px 0; border: none; border-top: 1px solid var(--md-outline-variant); }

    /* Modal */
    .modal-overlay { display: none; position: fixed; inset: 0; background: rgba(0, 0, 0, 0.5); z-index: 2000; align-items: center; justify-content: center; padding: 20px; }
    .modal-overlay.is-open { display: flex; }
    .modal-card { background: var(--md-surface); padding: 28px; border-radius: var(--md-radius-lg); max-width: 420px; width: 100%; box-shadow: var(--md-elev-3); }
    .modal-title { display: flex; align-items: center; gap: 9px; font-size: 19px; font-weight: 750; margin: 0 0 20px; color: var(--md-on-surface); }
    .modal-title svg { width: 22px; height: 22px; color: var(--md-error); }
    .modal-actions { display: flex; gap: 10px; }
    .modal-actions .btn { flex: 1; justify-content: center; }

    @media (max-width: 600px) {
        .profile-shell { padding: 20px 14px 44px; }
        .profile-hero { padding: 40px 18px 32px; border-radius: var(--md-radius-lg); }
        .profile-hero h1 { font-size: 27px; }
        .profile-avatar { width: 88px; height: 88px; border-width: 3px; }
        .profile-avatar svg { width: 38px; height: 38px; }
        .detail-card { padding: 20px; }
        .detail-grid { grid-template-columns: 1fr; }
        .profile-actions { flex-direction: column; }
        .fav-btn { width: 100%; height: 48px; }
    }

    /* ===== NOTIFICATIONS ===== */
    .notif-shell { padding: 32px 20px 56px; max-width: 720px; margin: 0 auto; }
    .notif-list { display: flex; flex-direction: column; gap: 12px; margin-top: 24px; }
    .notif-item {
        display: flex; align-items: flex-start; gap: 14px;
        background: var(--md-surface); border: 1px solid var(--md-surface-variant);
        border-radius: var(--md-radius-lg); padding: 16px 18px;
        box-shadow: var(--md-elev-1); transition: box-shadow .18s ease, transform .18s ease;
    }
    .notif-item:hover { box-shadow: var(--md-elev-2); transform: translateY(-1px); }
    .notif-item.unread { border-left: 4px solid var(--md-primary); background: var(--md-surface-dim); }
    .notif-item.is-admin { background: linear-gradient(135deg, #fdeef2, var(--md-surface)); border-color: #f6cdd8; }
    .notif-icon {
        flex-shrink: 0; width: 46px; height: 46px; border-radius: 50%;
        display: grid; place-items: center; color: var(--md-primary-dark);
    }
    .notif-item.is-admin .notif-icon { color: var(--md-secondary); }
    .notif-body { flex: 1; min-width: 0; }
    .notif-title { font-weight: 700; color: var(--md-primary); margin-bottom: 3px; font-size: 15px; }
    .notif-item.is-admin .notif-title { color: var(--md-secondary); }
    .notif-text { color: var(--md-on-surface); font-size: 14px; line-height: 1.5; margin: 0; }
    .notif-item.is-admin .notif-text { font-weight: 600; }
    .notif-time { color: var(--md-on-surface-variant); font-size: 12px; margin-top: 6px; display: inline-flex; align-items: center; gap: 5px; }
    .notif-time svg { width: 13px; height: 13px; }
    .notif-admin-badge {
        flex-shrink: 0; align-self: center; background: var(--md-secondary); color: #fff;
        padding: 4px 10px; border-radius: 999px; font-size: 11px; font-weight: 700; letter-spacing: .4px;
    }
    @media (max-width: 600px) {
        .notif-shell { padding: 24px 14px 44px; }
        .notif-item { padding: 14px; gap: 12px; }
        .notif-icon { width: 42px; height: 42px; }
    }

    /* ===== ACCOUNT SETTINGS ===== */
    .settings-shell { padding: 32px 20px 56px; max-width: 720px; margin: 0 auto; }
    .id-badge {
        background: var(--md-surface-dim); border: 1px solid var(--md-outline-variant);
        border-radius: var(--md-radius-md); padding: 18px 20px; margin-bottom: 24px;
    }
    .id-badge-label { color: var(--md-on-surface-variant); font-size: 11px; text-transform: uppercase; letter-spacing: .8px; font-weight: 700; }
    .id-badge-value { font-weight: 800; font-size: 28px; color: var(--md-primary); margin: 4px 0 2px; letter-spacing: -0.02em; }
    .id-badge-hint { font-size: 12px; color: var(--md-on-surface-variant); margin: 0; }
    .avatar-edit { display: flex; align-items: center; gap: 20px; flex-wrap: wrap; }
    .avatar-edit .profile-avatar { width: 104px; height: 104px; margin: 0; border-color: var(--md-outline-variant); background: var(--md-surface-variant); }
    .avatar-edit .profile-avatar svg { width: 46px; height: 46px; color: var(--md-on-surface-variant); opacity: 1; }
    .avatar-edit form { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .photo-main-badge {
        position: absolute; bottom: 8px; left: 8px; background: var(--md-success); color: #fff;
        padding: 3px 9px; border-radius: 999px; font-size: 10px; font-weight: 700; letter-spacing: .3px;
    }
    .photo-item .remove-btn { opacity: 1; }
    .settings-note { font-size: 12.5px; color: var(--md-on-surface-variant); margin-top: 8px; }
    .danger-text { color: var(--md-on-surface-variant); margin: 0 0 18px; font-size: 14px; }

    /* ===== EMAIL VERIFICATION STATUS ===== */
    .verify-status { display: flex; gap: 14px; align-items: flex-start; padding: 16px; border-radius: var(--md-radius-md); border: 1px solid var(--md-outline-variant); background: var(--md-surface-container); }
    .verify-status-icon { flex: 0 0 auto; width: 42px; height: 42px; border-radius: 50%; display: grid; place-items: center; }
    .verify-status-icon svg { width: 24px; height: 24px; }
    .verify-status.is-verified { border-color: rgba(34,153,84,0.35); background: var(--md-success-container, #e6f4ea); }
    .verify-status.is-verified .verify-status-icon { background: rgba(34,153,84,0.16); color: var(--md-success, #22994f); }
    .verify-status.is-pending .verify-status-icon { background: rgba(67,85,185,0.12); color: var(--md-primary); }
    .verify-status-title { margin: 0 0 3px; font-weight: 700; font-size: 15px; color: var(--md-on-surface); }
    .verify-status-text { margin: 0; font-size: 13.5px; line-height: 1.5; color: var(--md-on-surface-variant); }

    /* ===== PROFILE STRENGTH METER ===== */
    .profile-strength { display: flex; flex-direction: column; gap: 14px; background: var(--md-surface); border: 1px solid var(--md-outline-variant); border-radius: var(--md-radius-lg); padding: 20px; box-shadow: var(--md-elev-1); }
    .dashboard-strength { margin-top: 26px; }
    .ps-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .ps-label { font-weight: 700; font-size: 15px; color: var(--md-on-surface); display: flex; align-items: center; gap: 8px; }
    .ps-label svg { width: 18px; height: 18px; color: var(--md-primary); }
    .ps-pct { font-variant-numeric: tabular-nums; font-weight: 800; font-size: 20px; color: var(--md-primary); }
    .ps-bar { height: 12px; border-radius: 999px; background: var(--md-surface-variant); overflow: hidden; }
    .ps-fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, var(--md-secondary, #e91e63) 0%, var(--md-primary) 100%); transition: width 0.6s cubic-bezier(0.22, 1, 0.36, 1); }
    .ps-caption { font-size: 13px; color: var(--md-on-surface-variant); margin: 0; }
    .ps-tips { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
    .ps-tips li { display: flex; align-items: center; gap: 9px; font-size: 13.5px; color: var(--md-on-surface-variant); }
    .ps-tips li svg { width: 16px; height: 16px; flex: 0 0 auto; }
    .ps-tips li.done { color: var(--md-on-surface); }
    .ps-tips li.done svg { color: var(--md-success, #22994f); }
    .ps-tips li.todo svg { color: var(--md-on-surface-variant); opacity: 0.7; }
    .ps-check { display: inline-flex; align-items: center; justify-content: center; }

    /* Dismissible verify reminder banner on dashboards */
    .verify-banner { display: flex; align-items: center; gap: 12px; padding: 12px 16px; border-radius: var(--md-radius-md); background: var(--md-primary-container, #e4e8fb); border: 1px solid rgba(67,85,185,0.25); margin-bottom: 18px; }
    .verify-banner svg { width: 20px; height: 20px; flex: 0 0 auto; color: var(--md-primary); }
    .verify-banner-text { flex: 1; font-size: 13.5px; color: var(--md-on-surface); margin: 0; }
    .verify-banner-text a { font-weight: 650; }
    .verify-banner-close { background: none; border: none; cursor: pointer; color: var(--md-on-surface-variant); padding: 4px; border-radius: 6px; line-height: 0; }
    .verify-banner-close svg { width: 18px; height: 18px; }
    .google-handoff { display: flex; align-items: center; gap: 10px; padding: 11px 14px; border-radius: var(--md-radius-md); background: var(--md-surface-container, #f1eefb); border: 1px solid var(--md-outline-variant); margin-bottom: 18px; font-size: 13.5px; color: var(--md-on-surface); }
    .google-handoff svg { flex: 0 0 auto; }
    .support-contact-strip { display: flex; align-items: center; justify-content: center; gap: 8px; flex-wrap: wrap; text-align: center; margin: 18px auto 0; padding: 11px 16px; max-width: 720px; border-radius: 999px; background: rgba(255, 255, 255, 0.1); border: 1px solid rgba(255, 255, 255, 0.22); color: #fff; font-size: 13.5px; }
    .support-contact-strip svg { flex: 0 0 auto; width: 17px; height: 17px; }
    .support-contact-strip a { color: #fff; font-weight: 700; text-decoration: underline; }
    .google-auth-wrap { margin-top: 16px; }
    .google-auth-note { margin: 8px 0 0; text-align: center; font-size: 12px; color: var(--md-on-surface-variant); line-height: 1.5; }
    .google-auth-note a { font-weight: 700; }

    @media (max-width: 600px) {
        .settings-shell { padding: 24px 14px 44px; }
        .detail-card { padding: 20px; }
        .avatar-edit { gap: 16px; }
        .photo-gallery { grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); }
    }

    /* ===== COIN SHOP ===== */
    .coin-hero { background: linear-gradient(135deg, var(--md-primary) 0%, var(--md-secondary) 100%); color: #fff; padding: 52px 0; text-align: center; }
    .coin-hero h1 { font-size: clamp(30px, 5vw, 42px); color: #fff; margin: 0 0 12px; display: inline-flex; align-items: center; gap: 12px; }
    .coin-hero h1 svg { width: 34px; height: 34px; }
    .coin-hero-sub { font-size: 17px; opacity: 0.95; max-width: 620px; margin: 0 auto; color: #fff; }
    .coin-stats { margin-top: 26px; display: inline-flex; gap: 14px; flex-wrap: wrap; justify-content: center; background: rgba(255,255,255,0.14); padding: 18px 26px; border-radius: var(--md-radius-lg); }
    .coin-stat { display: flex; flex-direction: column; align-items: center; gap: 6px; min-width: 92px; }
    .coin-stat svg { width: 26px; height: 26px; }
    .coin-stat span { font-size: 13px; opacity: 0.95; }
    .coin-shop-shell { padding: 44px 20px 56px; }
    .min-notice { display: flex; align-items: center; justify-content: center; gap: 10px; background: var(--md-warning-container); border: 1px solid #edcd85; color: #6b4700; padding: 16px 20px; border-radius: var(--md-radius-md); margin-bottom: 30px; text-align: center; font-weight: 650; font-size: 15px; }
    .min-notice svg { width: 20px; height: 20px; flex-shrink: 0; }
    .shop-heading { text-align: center; margin-bottom: 34px; }
    .package-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 24px; align-items: start; }
    .package-card { position: relative; background: var(--md-surface); border: 1px solid var(--md-outline-variant); border-radius: var(--md-radius-lg); padding: 30px 24px; text-align: center; box-shadow: var(--md-elev-1); transition: transform var(--md-dur) var(--md-ease), box-shadow var(--md-dur) var(--md-ease); }
    .package-card:hover { transform: translateY(-4px); box-shadow: var(--md-elev-3); }
    .package-card.is-popular { border: 2px solid var(--md-primary); box-shadow: var(--md-elev-2); }
    .package-ribbon { position: absolute; top: -13px; left: 50%; transform: translateX(-50%); background: var(--md-primary); color: #fff; padding: 5px 18px; border-radius: 999px; font-size: 11px; font-weight: 800; letter-spacing: .6px; white-space: nowrap; }
    .package-coin-icon { width: 58px; height: 58px; margin: 0 auto 12px; border-radius: 50%; display: grid; place-items: center; background: var(--md-warning-container); color: #b26a00; }
    .package-coin-icon svg { width: 30px; height: 30px; }
    .package-amount { font-size: 34px; font-weight: 800; letter-spacing: -0.02em; margin: 0; color: var(--md-on-surface); }
    .package-coins-label { color: var(--md-on-surface-variant); margin: 2px 0 18px; font-size: 14px; }
    .package-price-box { background: var(--md-surface-dim); border-radius: var(--md-radius-md); padding: 14px; margin-bottom: 20px; }
    .package-price { font-size: 30px; font-weight: 800; color: var(--md-primary); margin: 0; }
    .package-rate { color: var(--md-on-surface-variant); font-size: 13px; margin: 2px 0 0; }
    .package-perks { list-style: none; text-align: left; margin: 0 0 24px; padding: 0; }
    .package-perks li { display: flex; align-items: center; gap: 9px; color: var(--md-on-surface-variant); font-size: 14px; padding: 5px 0; }
    .package-perks svg { width: 17px; height: 17px; color: var(--md-success); flex-shrink: 0; }
    .package-card .btn { width: 100%; justify-content: center; padding: 14px; font-size: 15px; }
    .payment-card { background: var(--md-surface); border: 1px solid var(--md-outline-variant); border-radius: var(--md-radius-lg); padding: 30px; margin-top: 40px; text-align: center; box-shadow: var(--md-elev-1); }
    .payment-card h3 { display: inline-flex; align-items: center; gap: 9px; margin: 0 0 12px; }
    .payment-card h3 svg { width: 22px; height: 22px; color: var(--md-primary); }
    .payment-methods { display: flex; justify-content: center; gap: 12px; flex-wrap: wrap; margin-top: 20px; }
    .payment-chip { display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-height: 44px; background: var(--md-surface-dim); border: 1px solid var(--md-outline-variant); padding: 10px 18px; border-radius: var(--md-radius-full); font-size: 14px; color: var(--md-on-surface); font-weight: 550; line-height: 1.25; text-align: left; }
    .payment-chip svg { width: 18px; height: 18px; color: var(--md-secondary); flex: 0 0 auto; }
    .payment-chip-button { font-family: inherit; cursor: pointer; transition: border-color var(--md-dur) var(--md-ease), background var(--md-dur) var(--md-ease), color var(--md-dur) var(--md-ease), box-shadow var(--md-dur) var(--md-ease); }
    .payment-chip-button:hover, .payment-chip-button.is-active { border-color: var(--md-primary); background: var(--md-primary-container, #fde8ec); color: var(--md-primary); box-shadow: 0 0 0 3px rgba(232, 70, 95, 0.12); }
    .payment-chip-button.is-active svg { color: var(--md-primary); }
    .payment-method-hint { font-size: 13px; color: var(--md-on-surface-variant); margin: 14px 0 0; }
    .pay-method-section { margin-bottom: 24px; }
    .pay-method-label { font-weight: 750; font-size: 14px; color: var(--md-on-surface); margin: 0 0 12px; }
    .pay-method-pills { display: flex; flex-wrap: wrap; gap: 9px; }
    .pay-pill { display: inline-flex; align-items: center; gap: 8px; min-height: 44px; padding: 10px 15px; border: 1px solid var(--md-outline-variant); border-radius: 999px; background: var(--md-surface-dim); color: var(--md-on-surface); font-family: inherit; font-size: 13.5px; font-weight: 650; line-height: 1.25; text-align: left; cursor: pointer; transition: border-color var(--md-dur) var(--md-ease), background var(--md-dur) var(--md-ease), color var(--md-dur) var(--md-ease), box-shadow var(--md-dur) var(--md-ease); }
    .pay-pill svg { width: 18px; height: 18px; flex: 0 0 auto; color: var(--md-secondary); }
    .pay-pill:hover, .pay-pill.is-active { border-color: var(--md-primary); background: rgba(232, 70, 95, 0.09); color: var(--md-primary); box-shadow: 0 0 0 3px rgba(232, 70, 95, 0.12); }
    .pay-pill.is-active svg { color: var(--md-primary); }
    .pay-panel[hidden] { display: none !important; }
    .pay-panel { margin-top: 4px; }
    .bank-amount-box { display: flex; flex-direction: column; align-items: center; gap: 2px; text-align: center; padding: 18px 16px; margin-bottom: 14px; border-radius: var(--md-radius-md); background: var(--md-primary-container, #fde8ec); border: 1px solid rgba(232, 70, 95, 0.22); }
    .bank-amount-label { font-size: 12px; font-weight: 750; text-transform: uppercase; letter-spacing: .6px; color: var(--md-on-surface-variant); }
    .bank-amount-value { font-size: 30px; font-weight: 800; letter-spacing: -0.02em; color: var(--md-primary); line-height: 1.15; }
    .bank-amount-coins { font-size: 13.5px; font-weight: 650; color: var(--md-on-surface-variant); }
    .bank-note { text-align: center; font-size: 14px; font-weight: 650; color: var(--md-on-surface); margin: 0 0 16px; }
    .bank-details { display: flex; flex-direction: column; gap: 8px; margin-bottom: 22px; }
    .bank-detail-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 10px 12px; border: 1px solid var(--md-outline-variant); border-radius: var(--md-radius-md); background: #fffaf8; text-align: left; }
    .bank-detail-text { flex: 1 1 180px; min-width: 0; }
    .bank-detail-label { display: block; font-size: 11px; font-weight: 750; text-transform: uppercase; letter-spacing: .5px; color: var(--md-on-surface-variant); margin-bottom: 2px; }
    .bank-detail-value { display: block; font-size: 14px; font-weight: 650; color: var(--md-on-surface); overflow-wrap: anywhere; }
    .copy-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 44px; min-width: 72px; padding: 0 12px; border-radius: 999px; border: 1px solid var(--md-outline-variant); background: var(--md-surface); color: var(--md-primary); font-family: inherit; font-size: 12.5px; font-weight: 750; cursor: pointer; flex: 0 0 auto; transition: background var(--md-dur) var(--md-ease), border-color var(--md-dur) var(--md-ease), color var(--md-dur) var(--md-ease); }
    .copy-btn svg { width: 16px; height: 16px; flex: 0 0 auto; }
    .copy-btn:hover { background: var(--md-primary-container, #fde8ec); border-color: var(--md-primary); }
    .copy-btn.is-copied { background: var(--md-success); border-color: var(--md-success); color: #fff; }
    .bank-proof-form { margin-top: 4px; }
    .upload-shell { max-width: 620px; margin: 0 auto; padding: 44px 20px 56px; }
    .upload-card { background: var(--md-surface); border: 1px solid var(--md-outline-variant); border-radius: var(--md-radius-xl); box-shadow: var(--md-elev-2); padding: 36px; }
    .upload-head { text-align: center; margin-bottom: 26px; }
    .upload-head .standalone-icon { margin-bottom: 16px; }
    .upload-head h2 { font-size: 25px; font-weight: 800; margin: 0; }
    .upload-purchase { color: var(--md-on-surface-variant); margin: 10px 0 0; font-size: 15px; }
    .upload-rate { color: var(--md-primary); font-size: 13px; margin: 4px 0 0; font-weight: 650; }
    .drop-preview { margin-top: 14px; }
    .drop-preview img { max-width: 200px; max-height: 200px; border-radius: var(--md-radius-md); box-shadow: var(--md-elev-1); }
    .upload-success { background: var(--md-success-container); border: 1px solid #a5dcbb; color: #145c37; padding: 16px; border-radius: var(--md-radius-md); margin-bottom: 24px; text-align: center; font-size: 14px; }
    .upload-success strong { color: #0f4a2c; }
    @media (max-width: 768px) {
        .package-grid { grid-template-columns: 1fr; }
        .coin-hero { padding: 40px 0; }
        .coin-stats { gap: 10px; padding: 16px; }
        .coin-shop-shell { padding: 32px 14px 48px; }
        .upload-shell { padding: 32px 14px 48px; }
        .upload-card { padding: 26px 20px; border-radius: var(--md-radius-lg); }
    }

    /* ===== MESSAGES INBOX PAGE ===== */
    .messages-shell { padding: 32px 20px 56px; max-width: 820px; margin: 0 auto; }
    .unread-pill { display: inline-flex; align-items: center; gap: 7px; min-height: 38px; padding: 0 14px; border-radius: var(--md-radius-full); font-size: 13px; font-weight: 700; white-space: nowrap; }
    .unread-pill svg { width: 16px; height: 16px; }
    .unread-pill.has-unread { background: var(--md-secondary); color: #fff; }
    .unread-pill.all-read { background: var(--md-success-container); color: #145c37; }
    @media (max-width: 600px) { .messages-shell { padding: 24px 14px 44px; } }

    /* =========================================================
       ADMIN PANEL
       ========================================================= */
    .admin-navbar { position: static; background: linear-gradient(135deg, #232849 0%, #1b1f3a 100%); box-shadow: var(--md-elev-2); }
    .admin-navbar .nav-content { display: flex; align-items: center; justify-content: space-between; gap: 16px; min-height: var(--nav-h); height: auto; flex-wrap: wrap; }
    .admin-brand { display: inline-flex; align-items: center; gap: 10px; color: #fff; font-size: 19px; font-weight: 800; letter-spacing: -0.02em; text-decoration: none; }
    .admin-brand .brand-mark { background: rgba(255,255,255,0.14); color: #fff; }
    .admin-nav-links { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .admin-nav-link { display: inline-flex; align-items: center; gap: 7px; color: rgba(255,255,255,0.82); text-decoration: none; font-size: 14px; font-weight: 600; padding: 8px 13px; border-radius: var(--md-radius-full); transition: background var(--md-dur) var(--md-ease), color var(--md-dur) var(--md-ease); }
    .admin-nav-link:hover { background: rgba(255,255,255,0.12); color: #fff; }
    .admin-nav-link.active { background: rgba(255,255,255,0.18); color: #fff; }
    .admin-nav-link svg { width: 17px; height: 17px; }
    .admin-shell { padding: 34px 20px 60px; }
    .admin-head { margin-bottom: 26px; }
    .admin-title { display: inline-flex; align-items: center; gap: 11px; font-size: clamp(23px, 3.4vw, 30px); font-weight: 800; letter-spacing: -0.02em; margin: 0; color: var(--md-on-surface); }
    .admin-title svg { width: 26px; height: 26px; color: var(--md-secondary); }
    .admin-subtitle { color: var(--md-on-surface-variant); margin: 8px 0 0; font-size: 14.5px; max-width: 760px; }
    .admin-quicknav { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 34px; }
    .admin-quicknav .btn { flex: 1; min-width: 190px; justify-content: center; }

    .table-wrap { width: 100%; overflow-x: auto; background: var(--md-surface); border: 1px solid var(--md-outline-variant); border-radius: var(--md-radius-lg); box-shadow: var(--md-elev-1); -webkit-overflow-scrolling: touch; scrollbar-width: thin; }
    .table-wrap table.data-table { display: table; width: max-content; min-width: 100%; max-width: none; overflow: visible; }
    .data-table { width: 100%; border-collapse: collapse; min-width: 700px; }
    .data-table .admin-actions { flex-wrap: nowrap; }
    .data-table th, .data-table td { white-space: nowrap; }
    .data-table .table-user { min-width: 190px; }
    .data-table thead th { text-align: left; font-size: 11.5px; text-transform: uppercase; letter-spacing: .7px; color: var(--md-on-surface-variant); font-weight: 750; padding: 14px 16px; border-bottom: 1px solid var(--md-outline-variant); background: var(--md-surface-dim); white-space: nowrap; }
    .data-table tbody td { padding: 14px 16px; border-bottom: 1px solid var(--md-surface-variant); font-size: 14px; color: var(--md-on-surface); vertical-align: middle; }
    .data-table tbody tr:last-child td { border-bottom: 0; }
    .data-table tbody tr:hover { background: var(--md-surface-dim); }
    .data-table .td-center { text-align: center; }
    .data-table .empty-row td { text-align: center; color: var(--md-on-surface-variant); padding: 44px 16px; }
    .table-user { display: flex; align-items: center; gap: 11px; }
    .table-user .avatar-placeholder { width: 42px; height: 42px; }
    .table-user-name { font-weight: 700; color: var(--md-on-surface); }
    .table-user-sub { font-size: 12px; color: var(--md-on-surface-variant); }
    .admin-actions { display: flex; gap: 7px; flex-wrap: wrap; align-items: center; }
    .admin-actions form { display: inline; margin: 0; }
    .btn-xs { min-height: 34px; padding: 0 12px; font-size: 12.5px; border-radius: var(--md-radius-full); }

    .status-chip { display: inline-flex; align-items: center; gap: 6px; padding: 4px 11px; border-radius: var(--md-radius-full); font-size: 12px; font-weight: 700; white-space: nowrap; }
    .status-chip svg { width: 13px; height: 13px; }
    .status-chip.is-pending { background: var(--md-warning-container); color: #7a5100; }
    .status-chip.is-approved, .status-chip.is-success, .status-chip.is-online { background: var(--md-success-container); color: #145c37; }
    .status-chip.is-rejected, .status-chip.is-blocked, .status-chip.is-danger { background: #fde3e3; color: #a31f1f; }
    .status-chip.is-info, .status-chip.is-verified { background: var(--md-info-container); color: #1e40af; }
    .status-chip.is-neutral { background: var(--md-surface-high); color: var(--md-on-surface-variant); }

    .assign-chip { display: inline-flex; align-items: center; gap: 8px; background: var(--md-primary-container); color: var(--md-primary-dark); padding: 7px 8px 7px 14px; border-radius: var(--md-radius-full); font-size: 13px; font-weight: 600; }
    .assign-chip button { position: relative; display: grid; place-items: center; width: 44px; height: 44px; margin: -10px -10px -10px -4px; border: 0; border-radius: 50%; background: transparent; color: var(--md-danger); cursor: pointer; transition: color .15s ease; }
    .assign-chip button::before { content: ''; position: absolute; width: 22px; height: 22px; border-radius: 50%; background: rgba(163, 31, 31, 0.12); transition: background .15s ease; }
    .assign-chip button:hover, .assign-chip button:focus-visible { color: #fff; outline: none; }
    .assign-chip button:hover::before, .assign-chip button:focus-visible::before { background: var(--md-danger); }
    .assign-chip button svg { position: relative; z-index: 1; width: 13px; height: 13px; }
    .assign-chips { display: flex; flex-wrap: wrap; gap: 9px; }
    .assign-empty { color: var(--md-on-surface-variant); font-size: 13px; margin: 0; }
    .assign-form { display: flex; gap: 10px; flex-wrap: wrap; }
    .assign-form select { flex: 1; min-width: 200px; }
    .assign-multi { flex-direction: column; align-items: stretch; gap: 12px; }
    .assign-picker { border: 1px solid var(--md-outline-variant); border-radius: var(--md-radius-md); background: var(--md-surface-container, #faf7f8); padding: 10px; }
    .assign-picker-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 6px; }
    .assign-picker-head .admin-section-label { margin: 0; }
    .assign-options { display: grid; gap: 4px; max-height: 260px; overflow-y: auto; }
    .assign-option { display: flex; align-items: center; gap: 12px; min-height: 44px; padding: 6px 10px; border-radius: var(--md-radius-sm, 10px); cursor: pointer; font-size: 14px; }
    .assign-option:hover, .assign-option:focus-within { background: var(--md-primary-container, #ffe8ec); }
    .assign-option input[type="checkbox"] { width: 20px; height: 20px; flex: 0 0 auto; accent-color: var(--md-primary); cursor: pointer; }
    .assign-option .assign-option-meta { color: var(--md-on-surface-variant); font-size: 12.5px; }
    .assign-multi .btn { align-self: flex-start; }

    /* =========================================================
       On/off switches — profile visibility & match toggles
       ========================================================= */
    .js-switch-form { margin: 0; display: inline-flex; align-items: center; gap: 10px; flex: 0 0 auto; }
    .switch {
        position: relative;
        display: inline-grid;
        place-items: center;
        width: 52px;
        min-width: 52px;
        height: 44px;
        padding: 0;
        border: 0;
        background: transparent;
        cursor: pointer;
        -webkit-tap-highlight-color: transparent;
        touch-action: manipulation;
    }
    .switch-track {
        position: relative;
        display: block;
        width: 48px;
        height: 28px;
        border-radius: 999px;
        background: #d7cfd2;
        box-shadow: inset 0 1px 2px rgba(0, 0, 0, 0.12);
        transition: background 180ms ease;
    }
    .switch-track::after {
        content: '';
        position: absolute;
        top: 3px;
        left: 3px;
        width: 22px;
        height: 22px;
        border-radius: 50%;
        background: #fff;
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);
        transition: transform 180ms ease;
    }
    .switch.is-on .switch-track { background: #2e9e5b; }
    .switch.is-on .switch-track::after { transform: translateX(20px); }
    .switch:focus-visible .switch-track { outline: 2px solid var(--md-primary); outline-offset: 3px; }
    .switch[disabled] { opacity: 0.6; cursor: wait; }
    .profile-state-label { font-size: 12px; font-weight: 700; color: var(--md-on-surface-variant); white-space: nowrap; }
    .profile-switch-form { flex-wrap: nowrap; }
    .admin-profile-toggle { display: inline-flex; }

    .profile-visibility-card {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        padding: 18px 20px;
        margin-bottom: 18px;
    }
    .profile-visibility-info h2 { margin: 0 0 4px; font-size: 17px; }
    .profile-visibility-info h2 span { color: #2e9e5b; }
    .profile-visibility-info p { margin: 0; color: var(--md-on-surface-variant); font-size: 13.5px; }

    .match-manager { padding: 20px; margin-bottom: 22px; }
    .match-manager-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
    .match-manager-head h2 { margin: 0 0 4px; font-size: 17px; }
    .match-manager-head p { margin: 0; color: var(--md-on-surface-variant); font-size: 13.5px; }
    .match-count { flex: 0 0 auto; font-size: 12px; font-weight: 700; color: var(--md-on-surface-variant); background: var(--md-surface-high, #f3edef); padding: 5px 11px; border-radius: 999px; white-space: nowrap; }
    .match-search, .assign-search {
        display: flex;
        align-items: center;
        gap: 9px;
        min-height: 46px;
        padding: 0 14px;
        margin-bottom: 12px;
        border: 1px solid var(--md-outline-variant);
        border-radius: var(--md-radius-full, 999px);
        background: var(--md-surface, #fff);
    }
    .match-search svg, .assign-search svg { width: 18px; height: 18px; flex: 0 0 auto; color: var(--md-on-surface-variant); }
    .match-search input, .assign-search input {
        flex: 1;
        min-width: 0;
        min-height: 44px;
        border: 0;
        outline: 0;
        background: transparent;
        font: inherit;
        font-size: 16px;
        color: inherit;
    }
    .match-search:focus-within, .assign-search:focus-within { border-color: var(--md-primary); box-shadow: 0 0 0 3px rgba(232, 70, 95, 0.14); }
    .match-list, .assign-toggle-list { display: grid; gap: 8px; }
    .match-row, .assign-toggle-row {
        display: flex;
        align-items: center;
        gap: 12px;
        min-height: 64px;
        padding: 8px 10px;
        border: 1px solid var(--md-outline-variant);
        border-radius: var(--md-radius-md, 14px);
        background: var(--md-surface, #fff);
        transition: opacity 160ms ease, background 160ms ease;
    }
    .match-row.is-off, .assign-toggle-row.is-off { opacity: 0.62; background: var(--md-surface-dim, #faf6f7); }
    .match-row .avatar-placeholder, .assign-toggle-row .avatar-placeholder {
        width: 46px;
        height: 46px;
        flex: 0 0 auto;
        border-radius: 50%;
        overflow: hidden;
        display: grid;
        place-items: center;
        background: var(--md-primary-container, #ffe8ec);
        color: var(--md-primary-dark, #a31f1f);
    }
    .match-row .avatar-placeholder img, .assign-toggle-row .avatar-placeholder img { width: 100%; height: 100%; object-fit: cover; }
    .match-row .avatar-placeholder svg, .assign-toggle-row .avatar-placeholder svg { width: 24px; height: 24px; }
    .match-row-info, .assign-toggle-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .match-row-info strong, .assign-toggle-info strong { font-size: 14.5px; }
    .match-row-info span, .assign-toggle-info span { color: var(--md-on-surface-variant); font-size: 12.5px; overflow-wrap: anywhere; }
    .match-row-badge { display: inline-block; align-self: flex-start; margin-top: 3px; padding: 2px 8px; border-radius: 999px; background: #fde3e3; color: #a31f1f; font-size: 11px; font-weight: 700; }
    .match-empty, .match-foot { margin: 10px 0 0; color: var(--md-on-surface-variant); font-size: 12.5px; }
    .match-foot { text-align: right; }

    .assign-by-male { padding: 20px; }
    .assign-global-search-card {
        background: var(--md-surface);
        border: 1px solid var(--md-outline-variant);
        border-radius: var(--md-radius-lg, 18px);
        padding: 16px;
        margin-bottom: 20px;
        box-shadow: var(--md-elev-1);
    }
    .assign-global-search-card .assign-search { margin-bottom: 8px; }
    .assign-global-search-meta { margin: 0; color: var(--md-on-surface-variant); font-size: 12.5px; font-weight: 600; }
    .assign-global-search-no-results { margin: 6px 0 0; color: var(--md-danger, #a31f1f); font-size: 13px; font-weight: 600; }
    .assign-male-tab[hidden], .admin-card[hidden], .assign-global-search-no-results[hidden] { display: none !important; }
    .assign-by-male-head { margin-bottom: 14px; }
    .assign-by-male-head h3 { margin: 0 0 4px; font-size: 18px; }
    .assign-by-male-head p { margin: 0; color: var(--md-on-surface-variant); font-size: 13.5px; }
    .assign-male-tabs {
        display: flex;
        gap: 8px;
        flex-wrap: nowrap;
        overflow-x: auto;
        max-width: 100%;
        padding: 2px 2px 10px;
        margin-bottom: 10px;
        -webkit-overflow-scrolling: touch;
        scrollbar-width: thin;
    }
    .assign-male-tab {
        flex: 0 0 auto;
        min-height: 44px;
        padding: 0 16px;
        border: 1px solid var(--md-outline-variant);
        border-radius: 999px;
        background: var(--md-surface, #fff);
        color: var(--md-on-surface);
        font: inherit;
        font-size: 13.5px;
        font-weight: 650;
        white-space: nowrap;
        cursor: pointer;
        -webkit-tap-highlight-color: transparent;
        touch-action: manipulation;
    }
    .assign-male-tab.active { background: var(--md-primary, #e8465f); border-color: var(--md-primary, #e8465f); color: #fff; }
    .assign-male-panel[hidden] { display: none; }
    .assign-panel-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 14px; }
    .admin-card-person { display: flex; align-items: center; gap: 12px; min-width: 0; }
    .admin-card-person .avatar-placeholder { width: 52px; height: 52px; flex: 0 0 auto; border-radius: 50%; overflow: hidden; display: grid; place-items: center; background: var(--md-primary-container, #ffe8ec); color: var(--md-primary-dark, #a31f1f); }
    .admin-card-person .avatar-placeholder img { width: 100%; height: 100%; object-fit: cover; }
    .admin-card-person .avatar-placeholder svg { width: 26px; height: 26px; }
    .admin-card-person h4 { margin: 0; font-size: 17px; }
    .admin-card-person p { margin: 3px 0 0; color: var(--md-on-surface-variant); font-size: 13px; overflow-wrap: anywhere; }
    .assign-toggle-row { width: 100%; box-sizing: border-box; cursor: default; }
    .admin-invite-toggle-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px; }
    .admin-invite-toggle-row .assign-toggle-info { flex: 1 1 150px; min-width: 0; }
    .admin-invite-toggle-row .admin-invite-manage { margin-left: auto; }
    .admin-invite-check { display: flex !important; align-items: center; gap: 10px; min-height: 44px; margin: 0 !important; font-weight: 600; cursor: pointer; }
    .admin-invite-check input[type="checkbox"],
    .form-group input[type="checkbox"] {
        width: 20px; height: 20px; min-height: 0; padding: 0; flex: 0 0 auto;
        accent-color: var(--md-primary); cursor: pointer;
    }
    .admin-invite-check input[type="checkbox"] { margin: 0; }
    .assign-toggle-foot { margin: 12px 0 0; text-align: right; color: var(--md-on-surface-variant); font-size: 12.5px; font-weight: 600; }
    .assign-toggle-row[hidden] { display: none; }
    .assign-chip.is-off { opacity: 0.6; }
    .assign-chip em { font-style: normal; font-size: 11.5px; opacity: 0.8; }
    .admin-profile-toggle .profile-state-label { font-size: 11.5px; }

    @media (max-width: 600px) {
        .profile-visibility-card { padding: 16px; gap: 10px; }
        .match-manager { padding: 16px 14px; }
        .match-manager-head { flex-direction: column; gap: 8px; }
        .match-row, .assign-toggle-row { gap: 9px; padding: 7px 8px; }
        .match-row .avatar-placeholder, .assign-toggle-row .avatar-placeholder { width: 42px; height: 42px; }
        .admin-card { padding: 18px 14px; }
        .admin-card-head { flex-wrap: wrap; }
        .assign-panel-head { align-items: flex-start; }
    }

    .admin-card { background: var(--md-surface); border: 1px solid var(--md-outline-variant); border-radius: var(--md-radius-lg); padding: 24px; margin-bottom: 20px; box-shadow: var(--md-elev-1); }
    .admin-card-head { display: flex; align-items: center; gap: 14px; margin-bottom: 18px; }
    .admin-card-head .avatar-placeholder { width: 54px; height: 54px; }
    .admin-card-head h4 { margin: 0; font-size: 17px; }
    .admin-card-head p { margin: 3px 0 0; color: var(--md-on-surface-variant); font-size: 13px; }
    .admin-section-label { color: var(--md-on-surface-variant); font-size: 13px; font-weight: 700; margin: 0 0 10px; }
    .stat-icon.is-female { color: var(--md-secondary); background: var(--md-secondary-container); }
    .stat-icon.is-male { color: #1d4fd0; background: var(--md-info-container); }
    .stat-icon.is-online { color: var(--md-success); background: var(--md-success-container); }
    .stat-icon.is-warning { color: #b26a00; background: var(--md-warning-container); }
    .stat-icon.is-danger { color: var(--md-danger); background: #fde3e3; }
    .stat-icon.is-purple { color: #7b1fa2; background: #f3e5f5; }
    .stats-card.has-icon { text-align: left; display: flex; flex-direction: column; gap: 4px; }
    .stats-card.has-icon .stats-number { font-size: 32px; margin: 8px 0 2px; }

    .admin-user-head { display: flex; align-items: center; gap: 20px; margin-bottom: 26px; }
    .admin-user-head .profile-avatar { width: 96px; height: 96px; margin: 0; border-color: var(--md-outline-variant); background: var(--md-surface-variant); }
    .admin-user-head .profile-avatar svg { width: 44px; height: 44px; color: var(--md-on-surface-variant); opacity: 1; }
    .admin-user-head h2 { margin: 0 0 4px; font-size: 26px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .admin-user-head p { margin: 0; color: var(--md-on-surface-variant); }
    .fact-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; margin-bottom: 28px; }
    .fact { background: var(--md-surface-dim); border: 1px solid var(--md-outline-variant); border-radius: var(--md-radius-md); padding: 16px 18px; }
    .fact-label { color: var(--md-on-surface-variant); font-size: 11px; text-transform: uppercase; letter-spacing: .7px; font-weight: 700; }
    .fact-value { font-weight: 750; font-size: 19px; color: var(--md-on-surface); margin: 5px 0 0; text-transform: none; }
    .admin-btn-row { display: flex; gap: 12px; flex-wrap: wrap; margin-top: 28px; }
    .admin-btn-row form { display: inline; margin: 0; }

    @media (max-width: 768px) {
        .admin-navbar .nav-content { min-height: 0; height: auto; padding-top: 10px; padding-bottom: 10px; row-gap: 8px; }
        .admin-nav-links { width: 100%; overflow-x: visible; flex-wrap: wrap; padding-bottom: 0; gap: 4px; }
        .admin-nav-link { white-space: nowrap; padding: 7px 10px; font-size: 13px; gap: 5px; }
        .admin-nav-link svg { width: 15px; height: 15px; }
        .admin-shell { padding: 24px 14px 48px; }
        .admin-quicknav .btn { min-width: 100%; }
        .fact-grid { grid-template-columns: 1fr 1fr; }
        .admin-user-head { flex-direction: column; text-align: center; }
        .admin-user-head h2 { justify-content: center; }
        .admin-btn-row .btn, .admin-btn-row form { width: 100%; }
        .admin-btn-row .btn { justify-content: center; }
    }

    /* =========================================================
       Global responsive hardening — phones, tablets, laptops
       ========================================================= */
    /* Never let media force horizontal scrolling */
    img, video, canvas, iframe, svg { max-width: 100%; }

    /* Long unbroken strings (emails, URLs) wrap instead of overflowing */
    .data-table td, .data-table th, .fact-value, .fact-label,
    .table-user-name, .table-user-sub, .notif-text, .notif-title,
    .inbox-preview, .inbox-content, .detail-card p, .admin-subtitle {
        overflow-wrap: anywhere;
        word-break: break-word;
    }
    .table-wrap, .admin-nav-links, .photo-gallery, .dashboard-inbox { max-width: 100%; }

    /* Dynamic viewport height: mobile browser chrome (address bar) no longer
       hides the chat input. Falls back to vh where dvh is unsupported. */
    @supports (height: 100dvh) {
        .chat-container, .chat-layout { min-height: calc(100dvh - var(--nav-h)); }
        body.auth-page, .standalone-center { min-height: 100dvh; }
    }

    /* ---- Small phones (<=400px): iPhone SE, older Android ---- */
    @media (max-width: 400px) {
        .container { padding: 0 14px; }
        h1 { font-size: 26px; }
        h2 { font-size: 21px; }
        .hero { padding: 34px 14px 44px; }
        .hero h1 { font-size: 30px; }
        .card, .admin-card, .detail-card, .upload-card, .payment-card { padding: 20px 16px; }
        .fact-grid { grid-template-columns: 1fr; }
        .admin-user-head { gap: 12px; }
        .btn { padding: 12px 16px; font-size: 14px; }
        .btn-block, .admin-btn-row .btn, .package-card .btn { width: 100%; }
        .package-grid { grid-template-columns: 1fr; }
        .coin-stats { flex-direction: column; }
        .payment-methods { flex-direction: column; align-items: stretch; }
        .logo { font-size: 16px; }
        .brand-mark { width: 28px; height: 28px; border-radius: 9px; }
        .bottom-nav-item span { font-size: 10px; }
        .profile-card-image { height: auto; aspect-ratio: 3 / 4; }
        .dashboard-profile-card .profile-media { height: auto; aspect-ratio: 3 / 4; }
        .messages-shell, .coin-shop-shell, .upload-shell,
        .admin-shell, .notif-shell, .settings-shell { padding-left: 14px; padding-right: 14px; }
    }

    /* ---- Very small / legacy screens (<=340px) ---- */
    @media (max-width: 340px) {
        .container { padding: 0 10px; }
        h1 { font-size: 23px; }
        .bottom-nav-item span { display: none; }
        .bottom-nav-item { gap: 0; }
    }

    /* ---- Landscape phones (short viewport): keep chat + nav usable ---- */
    @media (max-height: 480px) and (orientation: landscape) {
        :root { --nav-h: 54px; }
        .hero { padding: 26px 18px; }
        .bottom-nav { display: none; }
        body.has-bottom-nav { padding-bottom: 0; }
    }

    /* ---- Large laptops / desktops: comfortable content measure ---- */
    @media (min-width: 1600px) {
        .container, .nav-content { max-width: 1400px; }
    }

    /* =========================================================
       FINDYOURMATCH — "Ember Rose" Theme Refresh
       Warm, romantic, trustworthy. Modern dating-platform feel.
       Loaded last so it supersedes the base token set.
       ========================================================= */
    :root {
        --md-primary: #e8465f;
        --md-on-primary: #ffffff;
        --md-primary-dark: #c92f4b;
        --md-primary-light: #ff7b8f;
        --md-primary-container: #ffe4e9;
        --md-on-primary-container: #5c1020;

        --md-secondary: #ff7a59;
        --md-on-secondary: #ffffff;
        --md-secondary-dark: #e8603f;
        --md-secondary-container: #ffe9e1;
        --md-on-secondary-container: #6b2412;
        --md-accent: #ff7a59;

        --md-surface: #ffffff;
        --md-surface-dim: #fff8f5;
        --md-surface-container: #fff1ec;
        --md-surface-high: #fce7e0;
        --md-surface-variant: #f8e5df;
        --md-on-surface: #2a1a22;
        --md-on-surface-variant: #6f5a63;

        --md-outline: #cdb9c0;
        --md-outline-variant: #f2e3e0;

        --md-success: #1b8a5a;
        --md-success-container: #dff6e9;
        --md-warning: #b26a00;
        --md-warning-container: #fff1d6;
        --md-danger: #d23b47;
        --md-danger-container: #ffe1e1;
        --md-info: #3b6fe0;
        --md-info-container: #e3ecff;

        --md-elev-1: 0 1px 2px rgba(120, 40, 60, 0.05), 0 4px 14px rgba(120, 40, 60, 0.06);
        --md-elev-2: 0 2px 6px rgba(120, 40, 60, 0.06), 0 10px 28px rgba(120, 40, 60, 0.10);
        --md-elev-3: 0 8px 20px rgba(120, 40, 60, 0.10), 0 20px 48px rgba(120, 40, 60, 0.14);

        --md-radius-sm: 14px;
        --md-radius-md: 18px;
        --md-radius-lg: 24px;
        --md-radius-xl: 30px;

        /* Legacy aliases re-pointed */
        --primary: var(--md-primary);
        --primary-dark: var(--md-primary-dark);
        --primary-container: var(--md-primary-container);
        --secondary: var(--md-secondary);
        --secondary-container: var(--md-secondary-container);
        --accent: var(--md-accent);
        --surface: var(--md-surface);
        --surface-container: var(--md-surface-container);
        --surface-high: var(--md-surface-high);
        --outline: var(--md-outline);
        --text: var(--md-on-surface);
        --text-muted: var(--md-on-surface-variant);
        --dark: var(--md-on-surface);
        --light: var(--md-surface);
        --gray: var(--md-on-surface-variant);
        --gray-light: var(--md-outline-variant);
        --success: var(--md-success);
        --warning: var(--md-warning);
        --danger: var(--md-danger);
        --info: var(--md-info);
        --shadow-sm: var(--md-elev-1);
        --shadow-md: var(--md-elev-2);
        --shadow-lg: var(--md-elev-3);
        --shadow-glow: 0 8px 24px rgba(232, 70, 95, 0.32);
        --radius-sm: 14px;
        --radius-md: 18px;
        --radius-lg: 24px;
        --radius-xl: 999px;
    }

    body {
        font-family: "Plus Jakarta Sans", "Inter", "Segoe UI", ui-sans-serif, system-ui, -apple-system, sans-serif;
        background:
            radial-gradient(900px 480px at 100% -5%, rgba(255, 122, 89, 0.10), transparent 60%),
            radial-gradient(760px 420px at -10% 25%, rgba(232, 70, 95, 0.08), transparent 60%),
            var(--md-surface-dim);
        background-attachment: fixed;
        color: var(--md-on-surface);
        line-height: 1.65;
    }
    h1, h2, h3, h4, h5 { font-weight: 800; letter-spacing: -0.025em; }
    a { color: var(--md-primary); }
    ::selection { background: var(--md-primary-container); color: var(--md-on-primary-container); }

    /* Navbar — sleek sticky glass */
    .navbar {
        position: sticky; top: 0; z-index: 800;
        background: rgba(255, 255, 255, 0.84);
        backdrop-filter: saturate(160%) blur(18px);
        -webkit-backdrop-filter: saturate(160%) blur(18px);
        border-bottom: 1px solid rgba(242, 227, 224, 0.9);
        box-shadow: 0 1px 0 rgba(120, 40, 60, 0.03), 0 8px 24px rgba(120, 40, 60, 0.04);
    }
    .logo { color: var(--md-on-surface); font-weight: 800; }
    .brand-mark {
        border-radius: 50%;
        background: linear-gradient(140deg, #ff7a59 0%, #e8465f 55%, #c92f4b 100%);
        box-shadow: 0 6px 16px rgba(232, 70, 95, 0.35);
    }
    .icon-button:hover, .nav-messages:hover, .notification-bell:hover {
        color: var(--md-primary); background: var(--md-primary-container);
    }
    .notification-count, .nav-messages-badge, .message-badge, .bottom-nav-badge { background: var(--md-primary); }
    .bottom-nav {
        position: sticky; bottom: 0; z-index: 800;
        background: rgba(255, 255, 255, 0.92);
        backdrop-filter: blur(18px);
        -webkit-backdrop-filter: blur(18px);
        border-top: 1px solid var(--md-outline-variant);
        box-shadow: 0 -8px 24px rgba(120, 40, 60, 0.06);
    }
    .bottom-nav-item.active { color: var(--md-primary); font-weight: 700; }
    .bottom-nav-item.active::before { background: var(--md-primary-container); }

    /* Pill buttons with soft shadows and crisp hover feedback */
    .btn {
        border-radius: 999px; font-weight: 700; letter-spacing: 0.005em;
        min-height: 46px; padding: 0 26px;
        transition: transform .2s cubic-bezier(.2,0,0,1), box-shadow .2s cubic-bezier(.2,0,0,1),
                    background .2s, color .2s, border-color .2s, filter .2s;
    }
    .btn:hover { transform: translateY(-1px); }
    .btn:active { transform: translateY(0) scale(.97); }
    .btn-primary {
        background: linear-gradient(135deg, #f0566f 0%, #e8465f 45%, #d63653 100%);
        color: #fff; box-shadow: 0 6px 18px rgba(232, 70, 95, 0.30);
    }
    .btn-primary:hover {
        background: linear-gradient(135deg, #e8465f 0%, #d63653 60%, #c92f4b 100%);
        box-shadow: 0 10px 24px rgba(232, 70, 95, 0.38);
    }
    .btn-secondary {
        background: linear-gradient(135deg, #ff8b6b, #ff7a59);
        box-shadow: 0 6px 18px rgba(255, 122, 89, .3);
    }
    .btn-secondary:hover { background: linear-gradient(135deg, #ff7a59, #ee6544); box-shadow: 0 10px 24px rgba(255, 122, 89, .38); }
    .btn-outline {
        background: #fff; color: var(--md-primary);
        border: 1.5px solid #f3c3cc;
        box-shadow: 0 2px 8px rgba(120, 40, 60, 0.05);
    }
    .btn-outline:hover { background: var(--md-primary-container); border-color: var(--md-primary); box-shadow: 0 6px 16px rgba(232, 70, 95, .16); }
    .btn-success { background: linear-gradient(135deg, #2aa76e, #1b8a5a); box-shadow: 0 6px 16px rgba(27, 138, 90, .25); }
    .btn-success:hover { filter: brightness(0.95); box-shadow: 0 10px 22px rgba(27, 138, 90, .32); }
    .btn-danger { box-shadow: 0 6px 16px rgba(210, 59, 71, .28); }
    .btn-danger:hover { filter: brightness(0.94); }
    .btn-sm { min-height: 38px; padding: 0 18px; }
    .btn-lg { min-height: 56px; padding: 0 36px; font-size: 17px; }
    .photo-drop-label {
        border-radius: 999px;
        background: linear-gradient(135deg, #f0566f, #d63653);
        box-shadow: 0 6px 18px rgba(232, 70, 95, .3);
    }
    .filter-tag { border: 1.5px solid var(--md-outline-variant); background: #fff; }
    .filter-tag.active { background: var(--md-primary); border-color: var(--md-primary); }

    /* Cards — rounded-2xl, crisp white, soft warm shadow */
    .card, .profile-card, .dashboard-profile-card, .dashboard-stat,
    .detail-card, .filter-bar, .inbox-item, .notif-item, .profile-strength,
    .package-card, .payment-card, .admin-card, .stats-card, .upload-card, .table-wrap {
        border-radius: 24px;
        background: #fff;
        border: 1px solid #f6e7e4;
        box-shadow: 0 1px 2px rgba(120, 40, 60, .04), 0 8px 24px rgba(120, 40, 60, .06);
    }
    .card:hover, .profile-card:hover, .dashboard-profile-card:hover, .package-card:hover, .stats-card:hover {
        box-shadow: 0 2px 6px rgba(120, 40, 60, .06), 0 18px 44px rgba(120, 40, 60, .13);
        transform: translateY(-4px);
    }
    .profile-card-image {
        height: auto; aspect-ratio: 4 / 4.6;
        background: linear-gradient(150deg, #ffe4e9 0%, #ffe9e1 55%, #fff1ec 100%);
    }
    .profile-card-image img { object-position: 50% 22%; }
    .profile-fallback { color: var(--md-primary); background: radial-gradient(circle at 30% 20%, #fff, transparent 60%); }
    .profile-card-content { padding: 22px 22px 24px; }
    .profile-card h3 { font-size: 21px; letter-spacing: -0.02em; margin-bottom: 4px; }
    .profile-card .profile-bio {
        margin: 10px 0 12px; font-size: 14px; line-height: 1.55; color: var(--md-on-surface-variant);
        display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
    }
    .profile-card-tags { display: flex; flex-wrap: wrap; gap: 7px; margin-bottom: 18px; }
    .profile-card-tag {
        background: var(--md-primary-container); color: var(--md-on-primary-container);
        padding: 6px 13px; border-radius: 999px; font-size: 12px; font-weight: 700;
    }
    .profile-card-tag:nth-child(even) { background: var(--md-secondary-container); color: var(--md-on-secondary-container); }
    .profile-status {
        background: rgba(42, 26, 34, 0.62); backdrop-filter: blur(10px);
        padding: 6px 12px; font-size: 11.5px;
    }
    .card-flag { padding: 6px 12px; backdrop-filter: blur(8px); box-shadow: 0 4px 12px rgba(42, 26, 34, .18); }
    .card-flag-free { background: rgba(27, 138, 90, .92); }
    .card-flag-cost { background: rgba(178, 106, 0, .92); }
    .card-flag-verify { background: rgba(59, 111, 224, .92); }
    .card-fav { bottom: 14px; left: 14px; }
    .card-fav-btn { width: 44px; height: 44px; background: rgba(255, 255, 255, .95); box-shadow: 0 6px 16px rgba(42, 26, 34, .22); }
    .card-fav-btn.is-fav { background: linear-gradient(135deg, #f0566f, #d63653); }

    /* Pill badges & chips */
    .eyebrow {
        display: inline-flex; align-items: center; gap: 8px;
        padding: 7px 16px; margin-bottom: 18px;
        background: rgba(255, 255, 255, .78); border: 1px solid #f6cdd6;
        border-radius: 999px; color: var(--md-primary);
        font-size: 12px; font-weight: 800; letter-spacing: .1em; text-transform: uppercase;
        box-shadow: 0 4px 14px rgba(232, 70, 95, .10);
    }
    .meta-chip { background: #fff; border: 1px solid var(--md-outline-variant); }
    .interest-chip {
        background: var(--md-primary-container); color: var(--md-on-primary-container);
        font-weight: 700; padding: 8px 16px; border-radius: 999px;
    }
    .interest-chip:nth-child(3n+2) { background: var(--md-secondary-container); color: var(--md-on-secondary-container); }
    .interest-chip:nth-child(3n) { background: #f1ecff; color: #4f3a86; }
    .badge, .verified-badge, .badge-verified { background: var(--md-info-container); color: #2c53b8; }
    .badge-online { background: var(--md-success-container); color: var(--md-success); }

    /* Hero — warm, inviting, editorial */
    .hero {
        position: relative; overflow: hidden;
        padding: clamp(64px, 10vw, 132px) 24px clamp(60px, 9vw, 112px);
        background:
            radial-gradient(700px 420px at 88% 6%, rgba(255, 122, 89, 0.20), transparent 62%),
            radial-gradient(720px 460px at 4% 96%, rgba(232, 70, 95, 0.14), transparent 60%),
            linear-gradient(180deg, #fff6f3 0%, #fff8f5 100%);
        border-bottom: 1px solid #fbece8;
    }
    .hero::before, .hero::after {
        content: ""; position: absolute; border-radius: 50%; pointer-events: none;
    }
    .hero::before { width: 200px; height: 200px; top: 12%; left: 6%; background: radial-gradient(circle at 35% 35%, rgba(255, 122, 89, .30), rgba(255, 122, 89, 0) 70%); }
    .hero::after { width: 280px; height: 280px; bottom: -70px; right: 4%; background: radial-gradient(circle at 40% 40%, rgba(232, 70, 95, .24), rgba(232, 70, 95, 0) 70%); }
    .hero-content { max-width: 820px; }
    .hero h1 { font-size: clamp(38px, 6.4vw, 72px); font-weight: 800; letter-spacing: -0.04em; line-height: 1.04; margin-bottom: 22px; }
    .hero h1 .accent {
        background: linear-gradient(120deg, #e8465f 10%, #ff7a59 90%);
        -webkit-background-clip: text; background-clip: text;
        -webkit-text-fill-color: transparent; color: var(--md-primary);
    }
    .hero p { font-size: clamp(16px, 2.2vw, 20px); max-width: 600px; line-height: 1.65; margin-bottom: 36px; color: #6f5a63; }
    .hero-actions .btn-primary { box-shadow: 0 12px 30px rgba(232, 70, 95, 0.36); }
    .section-heading h2 { font-size: clamp(22px, 3vw, 30px); letter-spacing: -0.03em; }
    .section-heading p { font-size: 14.5px; }

    /* Dashboard */
    .dashboard-stat .stats-number { color: var(--md-on-surface); }
    .daily-limit-fill, .ps-fill { background: linear-gradient(90deg, #ff7a59, #e8465f); }
    .ps-pct { color: var(--md-primary); }
    .inbox-item { border-radius: 20px; }
    .inbox-item:hover { border-color: #f3c3cc; box-shadow: var(--md-elev-2); }
    .inbox-item.unread { border-left: 4px solid var(--md-primary); background: #fff7f8; }
    .avatar, .avatar-placeholder { background: linear-gradient(140deg, #ffe4e9, #ffe9e1); color: var(--md-primary); }

    /* Forms */
    .form-group input, .form-group select, .form-group textarea,
    input[type="text"], input[type="number"], input[type="email"], input[type="password"],
    input[type="url"], input[type="tel"], input[type="date"], select, textarea {
        border-radius: 14px; border: 1.5px solid #ecd9d6; background: #fffdfc; padding: 13px 16px;
    }
    input:focus, select:focus, textarea:focus {
        border-color: var(--md-primary) !important;
        box-shadow: 0 0 0 4px rgba(232, 70, 95, 0.14) !important;
    }
    .form-group label { font-weight: 700; font-size: 13.5px; color: #4a3340; }
    .photo-drop { border-radius: 20px; border: 2px dashed #f0c4cd; background: #fffaf8; }

    /* Auth pages — warm blush gradient */
    body.auth-page {
        background:
            radial-gradient(900px 540px at 12% -10%, rgba(255, 122, 89, 0.26), transparent 62%),
            radial-gradient(820px 620px at 108% 110%, rgba(232, 70, 95, 0.22), transparent 58%),
            linear-gradient(160deg, #fff4f0 0%, #ffe9e6 100%);
    }
    .auth-card {
        border-radius: 30px; border: 1px solid #fff;
        box-shadow: 0 24px 60px rgba(160, 60, 80, 0.16), 0 2px 8px rgba(160, 60, 80, 0.06);
    }
    .auth-title { font-size: 30px; letter-spacing: -0.03em; }
    .auth-brand-name {
        background: linear-gradient(120deg, #e8465f, #ff7a59);
        -webkit-background-clip: text; background-clip: text; -webkit-text-fill-color: transparent;
    }
    .auth-subtitle { font-size: 15px; }
    .auth-submit { min-height: 54px; font-size: 16px; box-shadow: 0 12px 28px rgba(232, 70, 95, 0.32); }
    .auth-footer-link a { color: var(--md-primary); }

    /* Profile detail */
    .profile-hero {
        border-radius: 30px;
        background:
            radial-gradient(500px 260px at 85% 0%, rgba(255, 200, 160, 0.45), transparent 60%),
            linear-gradient(135deg, #e8465f 0%, #ff7a59 100%);
        box-shadow: 0 18px 44px rgba(232, 70, 95, 0.28);
    }
    .profile-hero h1 { font-weight: 800; letter-spacing: -0.03em; }
    .profile-avatar { border-width: 4px; box-shadow: 0 10px 26px rgba(90, 20, 35, .28); }
    .presence-pill.online { background: rgba(255, 255, 255, .22); backdrop-filter: blur(8px); color: #fff; }
    .presence-pill .online-dot { background: #7dffb0; }
    .detail-title { color: var(--md-primary); font-size: 17px; font-weight: 800; letter-spacing: -0.01em; }
    .detail-item { border-radius: 16px; background: #fffaf8; border-color: #f6e7e4; }
    .prompt-card {
        background: linear-gradient(135deg, #fff4f0, #fff);
        border: 1px solid #fbe2dd; border-radius: 20px; padding: 20px 22px; margin-bottom: 12px;
    }
    .prompt-card:last-child { margin-bottom: 0; }
    .prompt-card .prompt-q { font-size: 12px; font-weight: 800; letter-spacing: .08em; text-transform: uppercase; color: var(--md-primary); margin-bottom: 6px; }
    .prompt-card .prompt-a { font-size: 17px; font-weight: 700; color: var(--md-on-surface); margin: 0; line-height: 1.45; }
    .about-text { font-size: 16px; line-height: 1.75; color: #52404a; }

    /* Chat */
    .message-bubble.sent { background: linear-gradient(135deg, #f0566f, #e0435d); }
    .chat-composer-box { border-color: #ecd9d6; }
    .chat-send-input { border-radius: 10px; border-color: transparent; }
    textarea.chat-send-input { border-radius: 10px; }
    .chat-photo-btn { border-radius: 18px; }

    /* Footer — deep plum */
    .site-footer {
        background:
            radial-gradient(600px 300px at 90% 0%, rgba(255, 122, 89, 0.14), transparent 60%),
            linear-gradient(160deg, #2c1a26 0%, #22131d 100%);
        border-radius: 34px 34px 0 0;
        margin-top: 64px;
    }
    .site-footer a { color: #ffd9cf; }
    .footer-tag { color: #c7aeb6; }
    .footer-col h4 { color: #fff; }
    .footer-col a, .footer-col p { color: #c7aeb6; }
    .footer-bottom { border-top-color: rgba(255, 255, 255, .1); color: #9d8590; }

    /* Admin */
    .admin-navbar { background: linear-gradient(135deg, #2c1a26 0%, #3a202e 100%); }
    .admin-navbar .brand-mark { background: linear-gradient(140deg, #ff7a59, #e8465f); }
    .admin-title svg { color: var(--md-primary); }

    /* Small polish */
    .empty-state-icon { color: var(--md-primary); opacity: .55; }
    .stat-icon { background: var(--md-primary-container); color: var(--md-primary); border-radius: 50%; }
    .unread-pill.has-unread { background: var(--md-primary); }
    .verify-banner { background: var(--md-primary-container); border-color: #f6cdd6; }
    .verify-banner svg { color: var(--md-primary); }
    .modal-card { border-radius: 26px; }
    ::-webkit-scrollbar-thumb { background: #efc9cf; border-color: #fff8f5; }

    @media (max-width: 768px) {
        .hero { padding: 46px 18px 54px; }
        .profile-card-image { height: auto; aspect-ratio: 4 / 4.4; }
        .site-footer { border-radius: 26px 26px 0 0; }
        .profile-hero { border-radius: 26px; }
    }

    /* Admin quick access on the regular dashboard (visible on mobile too) */
    .admin-access-card {
        display: flex; align-items: center; justify-content: space-between; gap: 16px;
        margin-bottom: 22px; padding: 16px 18px;
        background: linear-gradient(135deg, #232849 0%, #1b1f3a 100%);
        color: #fff; border-radius: var(--md-radius-lg);
        box-shadow: var(--md-elev-2);
    }
    .admin-access-info { display: flex; align-items: center; gap: 12px; min-width: 0; }
    .admin-access-icon {
        display: grid; place-items: center; flex: 0 0 auto;
        width: 44px; height: 44px; border-radius: 14px;
        background: rgba(255, 255, 255, 0.14); color: #fff;
    }
    .admin-access-icon svg { width: 22px; height: 22px; }
    .admin-access-info strong { display: block; font-size: 15px; font-weight: 800; }
    .admin-access-info span { display: block; margin-top: 2px; font-size: 13px; line-height: 1.4; color: rgba(255, 255, 255, 0.8); }
    .admin-access-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; flex-shrink: 0; }
    .admin-access-actions .btn { min-height: 44px; }
    .admin-access-actions .btn-outline {
        color: #fff; border-color: rgba(255, 255, 255, 0.45); background: rgba(255, 255, 255, 0.08);
        box-shadow: none;
    }
    .admin-access-actions .btn-outline:hover { background: rgba(255, 255, 255, 0.16); border-color: #fff; }
    @media (max-width: 640px) {
        .admin-access-card { flex-direction: column; align-items: stretch; gap: 12px; padding: 14px; }
        .admin-access-actions { flex-direction: column; align-items: stretch; }
        .admin-access-actions .btn { width: 100%; justify-content: center; }
    }

    /* =========================================================
       MOBILE-FIRST RESPONSIVE HARDENING (iOS + Android)
       Safe areas, dvh, 44px touch targets, 16px inputs,
       adaptive bottom navigation, zero horizontal overflow.
       ========================================================= */
    html {
        overflow-x: hidden;
        -webkit-text-size-adjust: 100%;
        text-size-adjust: 100%;
    }
    body {
        overflow-x: hidden;
        max-width: 100%;
        padding-left: env(safe-area-inset-left, 0px);
        padding-right: env(safe-area-inset-right, 0px);
    }
    img, video, canvas { max-width: 100%; height: auto; }

    /* Safe-area aware sticky top bar */
    .navbar { padding-top: env(safe-area-inset-top, 0px); }
    .nav-content { min-height: var(--nav-h); }

    /* Adaptive navigation: fixed thumb-zone bottom bar on mobile */
    .bottom-nav { padding-bottom: env(safe-area-inset-bottom, 0px); }
    body.has-bottom-nav,
    body:has(.bottom-nav) {
        padding-bottom: calc(var(--bottom-nav-h) + env(safe-area-inset-bottom, 0px) + 8px);
    }
    @media (max-width: 767px) {
        :root { --bottom-nav-h: 62px; }
        .bottom-nav {
            display: block;
            position: fixed;
            left: 0; right: 0; bottom: 0;
            z-index: 850;
            padding-left: env(safe-area-inset-left, 0px);
            padding-right: env(safe-area-inset-right, 0px);
            border-radius: 22px 22px 0 0;
            box-shadow: 0 -2px 6px rgba(120, 40, 60, .05), 0 -14px 34px rgba(120, 40, 60, .14);
        }
        .bottom-nav-inner { min-height: var(--bottom-nav-h); }
        .bottom-nav-item { min-height: 56px; }
        .bottom-nav-item span { font-size: 11px; line-height: 1.1; }
        .bottom-nav-item:active { transform: scale(.96); }
        .navbar .container > .nav-content { padding-left: 16px; padding-right: 16px; }
    }

    /* Dynamic viewport height: mobile browser bars never hide controls */
    body.auth-page, .standalone-center {
        min-height: 100vh;
        min-height: 100dvh;
    }
    .chat-container, .chat-layout {
        min-height: calc(100vh - var(--nav-h));
        height: calc(100dvh - var(--nav-h) - env(safe-area-inset-top, 0px));
        max-height: calc(100dvh - var(--nav-h) - env(safe-area-inset-top, 0px));
        width: 100%;
        max-width: 100%;
        overflow: hidden;
    }
    .chat-messages {
        overflow-y: auto;
        -webkit-overflow-scrolling: touch;
        overscroll-behavior: contain;
    }
    .chat-input-area {
        padding-bottom: calc(10px + env(safe-area-inset-bottom, 0px));
        padding-left: max(12px, env(safe-area-inset-left, 0px));
        padding-right: max(12px, env(safe-area-inset-right, 0px));
    }
    .chat-input-container, .chat-inner { max-width: min(820px, 100%); }
    .chat-send-input { min-height: 44px; font-size: 16px; }
    .chat-send-btn { min-height: 44px; min-width: 44px; flex-shrink: 0; }
    .msg-photo { max-width: min(260px, 68vw); max-height: min(340px, 52vh); }
    .msg-photo-fallback { width: min(200px, 68vw); max-width: 100%; height: min(200px, 68vw); aspect-ratio: 1; }

    /* Safe-area padding for auth / standalone / footer / shells */
    body.auth-page {
        padding: calc(28px + env(safe-area-inset-top, 0px)) max(16px, env(safe-area-inset-right, 0px)) calc(28px + env(safe-area-inset-bottom, 0px)) max(16px, env(safe-area-inset-left, 0px));
    }
    .profile-shell, .messages-shell, .notif-shell, .settings-shell, .upload-shell,
    .coin-shop-shell, .admin-shell {
        padding-left: max(16px, env(safe-area-inset-left, 0px));
        padding-right: max(16px, env(safe-area-inset-right, 0px));
    }
    .site-footer { padding-bottom: calc(28px + env(safe-area-inset-bottom, 0px)); }
    .container {
        padding-left: max(16px, env(safe-area-inset-left, 0px));
        padding-right: max(16px, env(safe-area-inset-right, 0px));
    }

    /* Touch-friendly targets: every control >= 44 x 44 px */
    .btn, .btn-sm, .btn-xs { min-height: 44px; }
    .btn-sm { padding-left: 18px; padding-right: 18px; }
    .btn, .icon-button, .nav-messages, .notification-bell, .card-fav-btn, .remove-btn,
    .filter-tag, .photo-drop-label, .verify-banner-close, .admin-nav-link,
    .bottom-nav-item, .chat-photo-btn, .photo-item, .chat-tool-btn, .chat-send-btn {
        touch-action: manipulation;
    }
    .icon-button, .nav-messages, .notification-bell { min-width: 44px; min-height: 44px; }
    .card-fav-btn { min-width: 44px; min-height: 44px; }
    .remove-btn { width: 44px; height: 44px; }
    .verify-banner-close { min-width: 44px; min-height: 44px; display: inline-grid; place-items: center; }
    .filter-tag { min-height: 44px; padding: 10px 18px; display: inline-flex; align-items: center; justify-content: center; }
    .photo-drop-label { min-height: 44px; }
    .chat-photo-btn { min-height: 44px; }
    .chat-tool-btn { min-width: 44px; min-height: 44px; }
    .chat-send-btn { min-height: 44px; }
    .admin-nav-link { min-height: 44px; }
    input[type="text"], input[type="number"], input[type="email"], input[type="password"],
    input[type="url"], input[type="tel"], input[type="date"], select, textarea {
        min-height: 48px;
    }

    /* Disable accidental text selection on tappable / swipeable chrome */
    .navbar, .bottom-nav, .btn, .icon-button, .nav-messages, .notification-bell,
    .card-fav-btn, .profile-card, .dashboard-profile-card, .photo-item, .filter-tag,
    .bottom-nav-item, .profile-actions, .chat-send-btn, .chat-tool-btn {
        -webkit-user-select: none;
        user-select: none;
        -webkit-touch-callout: none;
    }
    .about-text, .profile-bio, .msg-text, .inbox-preview, .prompt-a, input, textarea {
        -webkit-user-select: text;
        user-select: text;
    }

    /* iOS Safari zoom prevention: inputs never below 16px */
    input, select, textarea, .chat-send-input,
    .form-group input, .form-group select, .form-group textarea { font-size: 16px; }
    @media (max-width: 768px) {
        input, select, textarea, .chat-send-input,
        .form-group input, .form-group select, .form-group textarea { font-size: 16px !important; }
    }

    /* Tap feedback replaces hover-only affordances */
    .btn:active, .icon-button:active, .nav-messages:active, .notification-bell:active,
    .card-fav-btn:active, .filter-tag:active, .admin-nav-link:active { transform: scale(.96); }
    .profile-card:active, .dashboard-profile-card:active { transform: scale(.99); }
    .remove-btn, .photo-item .remove-btn { opacity: 1; }
    @media (hover: none) and (pointer: coarse) {
        .card-fav-btn, .remove-btn, .photo-item .remove-btn { opacity: 1; }
        .card:hover, .profile-card:hover, .dashboard-profile-card:hover, .package-card:hover, .stats-card:hover { transform: none; }
    }

    /* Flexible layouts: no fixed widths, no horizontal scrolling */
    .card, .profile-card, .dashboard-profile-card, .dashboard-stat, .detail-card,
    .filter-bar, .inbox-item, .notif-item, .profile-strength, .package-card,
    .payment-card, .admin-card, .stats-card, .upload-card, .auth-card, .table-wrap,
    .chat-container, .chat-layout, .messages-shell, .profile-shell, .settings-shell,
    .notif-shell, .upload-shell, .coin-shop-shell, .admin-shell {
        max-width: 100%;
    }
    .grid, .grid-2, .grid-3, .grid-4, .dashboard-profile-grid, .dashboard-stat-grid,
    .dashboard-columns, .package-grid, .filter-form, .detail-grid, .fact-grid,
    .profile-actions, .hero-actions, .fav-actions, .nav-actions, .chat-send-row,
    .chat-composer, .chat-composer-box, .chat-composer-toolbar, .chat-composer-tools {
        min-width: 0;
    }
    .grid > *, .dashboard-profile-grid > *, .dashboard-stat-grid > *,
    .dashboard-columns > *, .package-grid > *, .filter-form > *, .chat-send-row > *,
    .chat-composer-toolbar > *, .chat-composer-tools > * { min-width: 0; }
    .hero h1, .profile-card h3, .dashboard-profile-content h3, .chat-partner-name { overflow-wrap: anywhere; }
    .data-table, .table-wrap table.data-table { min-width: 640px; max-width: none; }
    .table-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; }

    /* Admin data tables become readable stacked cards on phones */
    @media (max-width: 640px) {
        .table-wrap:has(.data-table.has-head) {
            overflow-x: visible; background: transparent; border: 0; border-radius: 0; box-shadow: none;
        }
        .data-table.has-head,
        .table-wrap table.data-table.has-head {
            display: block; width: 100%; min-width: 0; max-width: 100%; border-collapse: separate;
        }
        .data-table.has-head thead { display: none; }
        .data-table.has-head tbody { display: flex; flex-direction: column; gap: 12px; width: 100%; }
        .data-table.has-head tbody tr {
            display: block; width: 100%; padding: 4px 16px;
            background: var(--md-surface); border: 1px solid var(--md-outline-variant);
            border-radius: 18px; box-shadow: var(--md-elev-1);
        }
        .data-table.has-head tbody tr:hover { background: var(--md-surface); }
        .data-table.has-head tbody td {
            display: flex; align-items: flex-start; justify-content: space-between; gap: 14px;
            width: auto; padding: 11px 0; border: 0; border-bottom: 1px solid var(--md-surface-variant);
            white-space: normal; text-align: right; font-size: 14px; overflow-wrap: anywhere;
        }
        .data-table.has-head tbody td:last-child { border-bottom: 0; }
        .data-table.has-head tbody td::before {
            content: attr(data-label); flex: 0 0 auto; max-width: 42%; text-align: left;
            font-size: 11px; font-weight: 750; letter-spacing: .6px; text-transform: uppercase;
            color: var(--md-on-surface-variant); padding-top: 2px;
        }
        .data-table.has-head tbody td:not([data-label])::before { display: none; }
        .data-table.has-head tbody td.ref-url-cell { flex-direction: column; align-items: stretch; gap: 8px; }
        .data-table.has-head tbody td.ref-url-cell::before { max-width: none; }
        .data-table.has-head tbody td.ref-url-cell .ref-url { min-width: 0; }
        .data-table.has-head tbody td > .table-user { flex-direction: column; align-items: flex-end; gap: 2px; text-align: right; }
        .data-table.has-head tbody td > .table-user:has(.avatar-placeholder) { flex-direction: row; align-items: center; text-align: left; }
        .data-table.has-head tbody td .table-user-name,
        .data-table.has-head tbody td .table-user-sub { white-space: normal; }
        .data-table.has-head tbody td .admin-actions { justify-content: flex-end; flex-wrap: wrap; }
        .data-table.has-head tbody td.empty-row { display: block; text-align: center; padding: 26px 12px; }
        .data-table.has-head tbody td.empty-row::before { display: none; }
        .data-table.has-head tbody tr:has(td.empty-row) { border: 0; box-shadow: none; background: transparent; padding: 0; }
    }
    .admin-quicknav .btn { min-width: min(190px, 100%); }
    .assign-form select { min-width: min(200px, 100%); }
    .form-group[style*="min-width"], .assign-form [style*="min-width"], .admin-shell [style*="min-width"] { min-width: 0 !important; }
    .modal-card { max-width: min(420px, 100%); }
    .auth-card.narrow { max-width: min(440px, 100%); }
    .auth-card.wide { max-width: min(720px, 100%); }
    .standalone-card { max-width: min(460px, 100%); }

    /* Small-screen tuning */
    @media (max-width: 767px) {
        .hero h1 { font-size: clamp(32px, 9vw, 44px); }
        .hero-actions { flex-direction: column; width: 100%; }
        .hero-actions .btn { width: 100%; }
        .profile-actions { flex-direction: column; }
        .profile-actions > .btn, .profile-actions .fav-btn { width: 100%; }
        .chat-send-btn { padding: 0 12px; }
        .chat-messages { padding: 14px 12px; }
        .msg-row { max-width: 86%; }
        .modal-card { padding: 22px 18px; }
        .profile-card-content { padding: 18px; }
        .section-heading { gap: 10px; }
        .page-title { font-size: 22px; }
    }
    @media (max-width: 480px) {
        .dashboard-profile-grid { grid-template-columns: 1fr; }
        .grid-2, .grid-3, .grid-4 { grid-template-columns: 1fr; }
        .bottom-nav-item span { font-size: 10.5px; }
    }

    /* Homepage auto-rotating female profile lineup */
    #frontProfiles { transition: opacity .22s ease, transform .22s ease; }
    #frontProfiles.is-refreshing { opacity: .35; transform: translateY(4px); }
    @media (prefers-reduced-motion: reduce) {
        #frontProfiles { transition: none; }
    }

    /* =========================================================
       MOBILE HEADER FIT — keep every navbar label readable.
       Buttons must never squash into circles or clip their text.
       ========================================================= */
    .navbar .btn, .navbar .coin-pill, .navbar .nav-user, .navbar .unread-pill {
        overflow-wrap: normal;
        word-break: keep-all;
        white-space: nowrap;
    }

    /* Shared back button (injected into every inner page) */
    .back-button {
        display: inline-flex; align-items: center; justify-content: center; gap: 6px;
        min-width: 44px; height: 44px; padding: 0 14px;
        border: 1px solid var(--md-outline-variant); border-radius: 999px;
        background: var(--md-surface); color: var(--md-on-surface-variant);
        font-family: inherit; font-size: 13px; font-weight: 700; line-height: 1;
        text-decoration: none; white-space: nowrap; flex: 0 0 auto; cursor: pointer;
        box-shadow: 0 2px 8px rgba(120, 40, 60, 0.06);
        transition: background .2s, color .2s, border-color .2s, transform .2s;
    }
    .back-button svg { width: 18px; height: 18px; flex: 0 0 auto; }
    .back-button:hover { background: var(--md-primary-container); color: var(--md-primary); border-color: #f3c3cc; }
    .back-button:active { transform: scale(.96); }
    .back-button:focus-visible { outline: 3px solid rgba(232, 70, 95, 0.35); outline-offset: 2px; }
    .back-floating {
        position: fixed; top: calc(14px + env(safe-area-inset-top, 0px));
        left: max(14px, env(safe-area-inset-left, 0px)); z-index: 900;
    }
    .navbar .nav-content > .logo { margin-right: auto; }
    .admin-navbar .nav-content > .admin-brand { margin-right: auto; }
    .auth-card > .back-button, .standalone-card > .back-button { margin-bottom: 16px; }
    .standalone-card > .back-button { margin-left: auto; margin-right: auto; }
    @media (max-width: 768px) {
        .navbar .back-button, .admin-navbar .back-button {
            width: 44px; min-width: 44px; padding: 0;
        }
        .navbar .back-button .back-button-label,
        .admin-navbar .back-button .back-button-label { display: none; }
        /* Keep the header uncluttered; the page itself shows the unread count */
        .navbar .nav-actions .unread-pill { display: none; }
    }
    @media (max-width: 768px) {
        .navbar .container > .nav-content { padding-left: 14px; padding-right: 14px; gap: 8px; }
        .navbar .logo { font-size: 16px; gap: 7px; flex: 0 0 auto; min-width: 0; }
        .navbar .brand-mark { width: 30px; height: 30px; flex: 0 0 auto; }
        .navbar .brand-mark svg { width: 18px; height: 18px; }

        .navbar .nav-actions,
        .navbar .dashboard-nav-actions {
            flex: 1 1 auto;
            min-width: 0;
            justify-content: flex-end;
            gap: 6px;
            flex-wrap: nowrap;
        }
        .navbar .nav-actions > *,
        .navbar .dashboard-nav-actions > * { flex: 0 0 auto; }

        /* Message and alert icons are duplicated in the bottom tab bar,
           so hiding them frees space for the real page actions. */
        .navbar .nav-actions .nav-messages,
        .navbar .nav-actions .message-icon,
        .navbar .nav-actions .notification-bell,
        .navbar .dashboard-nav-actions .nav-messages,
        .navbar .dashboard-nav-actions .message-icon,
        .navbar .dashboard-nav-actions .notification-bell { display: none; }

        /* Signed-out header: the bottom tab bar already has "Sign in",
           so keep only the primary "Start matching" action. */
        .navbar .nav-actions .btn-outline { display: none; }

        .navbar .btn-sm { padding-left: 14px; padding-right: 14px; font-size: 13px; }
        .navbar .coin-pill { min-height: 40px; padding: 0 11px; font-size: 12.5px; gap: 5px; }
        .navbar .unread-pill { padding: 5px 10px; font-size: 12px; }

        /* Dashboard header on phones: compact coin pill + icon-only logout */
        .navbar .dashboard-nav-actions .btn-success { display: none; }
        .navbar .dashboard-nav-actions .coin-pill { display: inline-flex; }
        .navbar .dashboard-nav-actions .nav-logout {
            width: 44px; min-width: 44px;
            padding: 0; gap: 0;
        }
        .navbar .dashboard-nav-actions .nav-logout .nav-logout-label { display: none; }

        /* Homepage header: drop the duplicate coin pill to keep Dashboard roomy */
        .navbar .nav-actions .coin-pill { display: none; }
    }
    @media (max-width: 360px) {
        .navbar .logo { font-size: 15px; gap: 6px; }
        .navbar .brand-mark { width: 28px; height: 28px; }
        .navbar .btn-sm { padding-left: 12px; padding-right: 12px; font-size: 12.5px; }
        .navbar .coin-pill { padding: 0 9px; }
    }
    @media (max-width: 330px) {
        /* Very narrow legacy phones: brand mark alone is enough */
        .navbar .logo { font-size: 0; gap: 0; }
    }

    /* =========================================================
       FAVORITE (HEART) BUTTON + TOAST NOTIFICATIONS
       ========================================================= */
    .card-fav-btn,
    .fav-btn {
        position: relative;
        --heart: #e8465f;
        color: var(--heart);
        background: rgba(255, 255, 255, .96);
        border: 1.5px solid rgba(232, 70, 95, .38);
        box-shadow: 0 6px 16px rgba(42, 26, 34, .18);
        transition: background .25s cubic-bezier(.2, 0, 0, 1), color .25s cubic-bezier(.2, 0, 0, 1),
                    border-color .25s cubic-bezier(.2, 0, 0, 1), box-shadow .25s cubic-bezier(.2, 0, 0, 1),
                    transform .2s cubic-bezier(.2, 0, 0, 1);
    }
    .fav-btn { width: 54px; height: 54px; min-width: 54px; padding: 0; border-radius: 50%; }
    .card-fav-btn:hover,
    .fav-btn:hover {
        background: #fff;
        border-color: var(--heart);
        box-shadow: 0 8px 20px rgba(232, 70, 95, .34);
        transform: scale(1.06);
    }
    .card-fav-btn svg,
    .fav-btn svg {
        transition: fill .25s cubic-bezier(.2, 0, 0, 1), transform .25s cubic-bezier(.2, 0, 0, 1);
        transform-origin: center;
    }
    .card-fav-btn.is-fav,
    .fav-btn.is-fav {
        background: linear-gradient(135deg, #ffffff 0%, #fff0f3 100%);
        color: var(--heart);
        border-color: var(--heart);
        box-shadow: 0 0 0 4px rgba(232, 70, 95, .14), 0 10px 24px rgba(232, 70, 95, .36);
    }
    .card-fav-btn.is-fav svg,
    .fav-btn.is-fav svg { fill: currentColor; }
    .card-fav-btn.heart-pop svg,
    .fav-btn.heart-pop svg { animation: fymHeartPop 480ms cubic-bezier(.2, 0, 0, 1); }
    @keyframes fymHeartPop {
        0%   { transform: scale(1); }
        30%  { transform: scale(1.4) rotate(-7deg); }
        55%  { transform: scale(.9) rotate(4deg); }
        75%  { transform: scale(1.12) rotate(-2deg); }
        100% { transform: scale(1) rotate(0); }
    }
    .card-fav-btn.heart-pop::after,
    .fav-btn.heart-pop::after {
        content: ""; position: absolute; inset: -3px; border-radius: inherit;
        border: 2px solid rgba(232, 70, 95, .55); pointer-events: none;
        animation: fymHeartBurst 520ms cubic-bezier(.2, 0, 0, 1) forwards;
    }
    @keyframes fymHeartBurst {
        0%   { opacity: .6; transform: scale(.92); }
        100% { opacity: 0; transform: scale(1.55); }
    }

    /* Sleek, non-blocking toast stack */
    #fymToastStack {
        position: fixed;
        top: calc(20px + env(safe-area-inset-top, 0px));
        right: max(20px, env(safe-area-inset-right, 0px));
        z-index: 4000;
        display: flex; flex-direction: column; gap: 10px; align-items: flex-end;
        width: min(360px, calc(100vw - 32px));
        pointer-events: none;
    }
    .fym-toast {
        position: relative; overflow: hidden;
        display: flex; align-items: center; gap: 12px;
        width: 100%; padding: 13px 16px;
        background: rgba(255, 255, 255, .97);
        border: 1px solid #f6e7e4;
        border-radius: 18px;
        box-shadow: 0 4px 10px rgba(120, 40, 60, .08), 0 18px 44px rgba(120, 40, 60, .18);
        backdrop-filter: blur(14px);
        -webkit-backdrop-filter: blur(14px);
        color: var(--md-on-surface);
        font-size: 14px; font-weight: 700; line-height: 1.35;
        pointer-events: none;
        animation: fymToastIn 360ms cubic-bezier(.2, .9, .3, 1.2) both;
    }
    .fym-toast.is-leaving { animation: fymToastOut 260ms cubic-bezier(.4, 0, 1, 1) forwards; }
    .fym-toast-icon {
        flex-shrink: 0; width: 36px; height: 36px; border-radius: 50%;
        display: grid; place-items: center;
    }
    .fym-toast-icon svg { width: 19px; height: 19px; display: block; }
    .fym-toast--added .fym-toast-icon { background: linear-gradient(135deg, #ffe4e9, #ffe9e1); color: #e8465f; }
    .fym-toast--added::after {
        content: ""; position: absolute; left: 0; right: 0; bottom: 0; height: 3px;
        background: linear-gradient(90deg, #ff7a59, #e8465f);
        transform-origin: left; animation: fymToastTimer 3s linear forwards;
    }
    .fym-toast--removed .fym-toast-icon { background: #f3edea; color: #7a6870; }
    .fym-toast--removed::after {
        content: ""; position: absolute; left: 0; right: 0; bottom: 0; height: 3px;
        background: #b9a7ae;
        transform-origin: left; animation: fymToastTimer 3s linear forwards;
    }
    .fym-toast--success .fym-toast-icon { background: linear-gradient(135deg, #dff6e9, #eafaf1); color: #1b8a5a; }
    .fym-toast--success::after {
        content: ""; position: absolute; left: 0; right: 0; bottom: 0; height: 3px;
        background: linear-gradient(90deg, #1b8a5a, #ff7a59);
        transform-origin: left; animation: fymToastTimer 3s linear forwards;
    }
    .fym-toast--error .fym-toast-icon { background: #fde8ea; color: #d23b47; }
    .fym-toast--error::after {
        content: ""; position: absolute; left: 0; right: 0; bottom: 0; height: 3px;
        background: #d23b47;
        transform-origin: left; animation: fymToastTimer 3s linear forwards;
    }
    @keyframes fymToastIn {
        from { opacity: 0; transform: translateY(-14px) scale(.96); }
        to   { opacity: 1; transform: translateY(0) scale(1); }
    }
    @keyframes fymToastOut {
        from { opacity: 1; transform: translateY(0) scale(1); }
        to   { opacity: 0; transform: translateY(-10px) scale(.97); }
    }
    @keyframes fymToastTimer { from { transform: scaleX(1); } to { transform: scaleX(0); } }
    @media (max-width: 767px) {
        #fymToastStack {
            top: auto;
            right: auto;
            left: 50%;
            bottom: calc(var(--bottom-nav-h) + env(safe-area-inset-bottom, 0px) + 18px);
            transform: translateX(-50%);
            align-items: center;
        }
        .fym-toast { border-radius: 16px; }
        .chat-page #fymToastStack { bottom: calc(84px + env(safe-area-inset-bottom, 0px)); }
    }

    /* =========================================================
       AUTH OTP + PASSWORD RESET
       ========================================================= */
    .otp-icon { width: 68px; height: 68px; margin: 18px auto 14px; border-radius: 22px; display: grid; place-items: center; color: var(--md-primary); background: linear-gradient(135deg, #ffe4e9, #fff1ec); border: 1px solid #ffd7d0; box-shadow: 0 10px 24px rgba(232, 70, 95, .14); }
    .otp-icon svg { width: 32px; height: 32px; }
    .otp-card .auth-subtitle { margin-bottom: 22px; line-height: 1.55; }
    .otp-subtitle strong { color: var(--md-on-surface); overflow-wrap: anywhere; }
    .otp-neutral-note { background: #f7f2ef; border: 1px solid #efe3de; color: #6b5560; border-radius: 14px; padding: 10px 14px; font-size: 13px; line-height: 1.45; margin: 0 0 12px; }
    .otp-inputs { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: clamp(6px, 2vw, 10px); margin: 0 0 16px; }
    .otp-digit { width: 100%; min-width: 0; aspect-ratio: 0.86; height: auto; min-height: 52px; padding: 0 !important; text-align: center; font-size: 24px !important; font-weight: 800; color: var(--md-on-surface); background: #fffaf8; border: 1.5px solid #f0d9d5; border-radius: 16px; caret-color: var(--md-primary); transition: border-color .18s ease, box-shadow .18s ease, background .18s ease, transform .18s ease; -webkit-appearance: none; appearance: none; }
    .otp-digit:focus { outline: none; background: #fff; border-color: var(--md-primary); box-shadow: 0 0 0 4px rgba(232, 70, 95, .16); transform: translateY(-1px); }
    .otp-shake { animation: otpShake 360ms cubic-bezier(.36, .07, .19, .97); }
    @keyframes otpShake { 10%, 90% { transform: translateX(-2px); } 20%, 80% { transform: translateX(4px); } 30%, 50%, 70% { transform: translateX(-6px); } 40%, 60% { transform: translateX(6px); } }
    .auth-error { background: #fdecee; border: 1px solid #f8c9cf; color: #b22a38; border-radius: 14px; padding: 11px 14px; font-size: 13.5px; font-weight: 600; line-height: 1.45; margin: 0 0 14px; text-align: left; }
    .auth-error[hidden] { display: none !important; }
    .otp-actions { display: flex; flex-direction: column; align-items: center; gap: 8px; margin-top: 14px; }
    .otp-resend-btn { width: 100%; min-height: 48px; padding: 12px 18px; font-size: 14px; }
    .otp-resend-btn:disabled { opacity: .55; cursor: not-allowed; box-shadow: none; transform: none; }
    .otp-resend-timer { font-size: 12.5px; font-weight: 600; color: var(--md-on-surface-variant); }
    .otp-resend-timer[hidden] { display: none; }
    .otp-open-email { margin-top: 12px; min-height: 48px; gap: 8px; font-size: 14px; }
    .otp-open-email svg { width: 18px; height: 18px; }
    .otp-dev-box { margin-top: 16px; padding: 12px 14px; border-radius: 16px; background: #fff7ed; border: 1px dashed #f3c9a8; display: flex; flex-direction: column; align-items: center; gap: 4px; text-align: center; }
    .otp-dev-box[hidden] { display: none !important; }
    .otp-dev-label { font-size: 11.5px; font-weight: 700; letter-spacing: .02em; color: #9a5b2a; }
    .otp-dev-code { font-family: "Courier New", ui-monospace, monospace; font-size: 28px; letter-spacing: 8px; padding-left: 8px; color: var(--md-primary); }
    .otp-dev-hint { font-size: 12px; color: #9a7a66; }

    .password-field { position: relative; }
    .password-field input { padding-right: 56px !important; }
    .password-toggle { position: absolute; top: 50%; right: 6px; transform: translateY(-50%); width: 44px; height: 44px; min-width: 44px; min-height: 44px; border: 0; background: transparent; color: var(--md-on-surface-variant); border-radius: 50%; display: grid; place-items: center; cursor: pointer; transition: background .18s ease, color .18s ease; }
    .password-toggle:hover { background: #fff0ec; color: var(--md-primary); }
    .password-toggle svg { width: 21px; height: 21px; }
    .password-toggle .eye-off { display: none; }
    .password-toggle.is-visible .eye-open { display: none; }
    .password-toggle.is-visible .eye-off { display: block; }
    .password-strength { height: 6px; background: #f5e9e6; border-radius: 999px; overflow: hidden; margin: 10px 0 6px; }
    .password-strength-bar { display: block; height: 100%; width: 0; border-radius: 999px; background: #d8c6c4; transition: width .25s ease, background .25s ease; }
    .password-strength-bar.is-weak { background: #e0525f; }
    .password-strength-bar.is-fair { background: #f09a3e; }
    .password-strength-bar.is-good { background: #e8b83a; }
    .password-strength-bar.is-strong { background: #2a9d68; }
    .password-hint { margin: 0; font-size: 12.5px; line-height: 1.45; color: var(--md-on-surface-variant); }
    .password-hint.is-weak { color: #c0394a; }
    .password-hint.is-fair { color: #b26a00; }
    .password-hint.is-good { color: #967800; }
    .password-hint.is-strong { color: #1b8a5a; }
    .password-hint[hidden] { display: none !important; }
    .password-match-hint.is-match { color: #1b8a5a; font-weight: 700; }
    .password-match-hint.is-mismatch { color: #c0394a; font-weight: 600; }
    @media (max-width: 420px) {
        .otp-inputs { gap: 6px; }
        .otp-digit { min-height: 48px; font-size: 21px !important; border-radius: 13px; }
        .otp-dev-code { font-size: 24px; letter-spacing: 6px; }
    }

    /* =========================================================
       Compact spotlight profile cards (homepage + dashboard)
       ========================================================= */
    #frontProfiles,
    .dashboard-profile-grid {
        display: grid;
        grid-template-columns: repeat(6, minmax(0, 1fr));
        gap: 14px;
        align-items: stretch;
    }
    .all-profiles-grid {
        display: grid;
        grid-template-columns: repeat(4, minmax(0, 1fr));
        gap: 16px;
        align-items: stretch;
    }
    #frontProfiles .profile-card,
    .all-profiles-grid .profile-card,
    .dashboard-profile-card {
        position: relative;
        border-radius: 16px;
        overflow: hidden;
        border: 1px solid #f1e1e4;
        background: #fff;
        box-shadow: 0 4px 14px rgba(120, 40, 60, .08);
        cursor: pointer;
        transition: transform .2s ease, box-shadow .2s ease;
    }
    #frontProfiles .profile-card:hover,
    .all-profiles-grid .profile-card:hover,
    .dashboard-profile-card:hover {
        transform: translateY(-3px);
        box-shadow: 0 10px 24px rgba(120, 40, 60, .16);
    }
    #frontProfiles .profile-card-image,
    .all-profiles-grid .profile-card-image,
    .dashboard-profile-card .profile-media {
        position: relative;
        width: 100%;
        height: auto;
        aspect-ratio: 3 / 4.35;
        overflow: hidden;
        background: #fff;
    }
    #frontProfiles .profile-card-image img,
    .all-profiles-grid .profile-card-image img,
    .dashboard-profile-card .profile-media img {
        width: 100%;
        height: 100%;
        display: block;
        object-fit: cover;
        object-position: 50% 20%;
    }
    #frontProfiles .profile-card-image::after,
    .all-profiles-grid .profile-card-image::after,
    .dashboard-profile-card .profile-media::after {
        content: "";
        position: absolute;
        inset: 45% 0 0;
        z-index: 2;
        pointer-events: none;
        background: linear-gradient(180deg, rgba(18, 18, 22, 0) 0%, rgba(18, 18, 22, .38) 45%, rgba(18, 18, 22, .82) 100%);
    }
    .compact-card-link {
        position: absolute;
        inset: 0;
        z-index: 4;
        border-radius: inherit;
    }
    .compact-card-link:focus-visible {
        outline: 2px solid var(--md-primary);
        outline-offset: -3px;
    }
    #frontProfiles .profile-card .card-flag,
    .all-profiles-grid .profile-card .card-flag {
        top: 10px;
        left: 10px;
        z-index: 3;
        padding: 4px 9px;
        font-size: 10px;
        line-height: 1.2;
    }
    #frontProfiles .profile-card .card-flag svg,
    .all-profiles-grid .profile-card .card-flag svg { width: 11px; height: 11px; }
    #frontProfiles .profile-card .card-flag-verify,
    .all-profiles-grid .profile-card .card-flag-verify {
        top: 10px;
        right: auto;
        left: 10px;
    }
    #frontProfiles .profile-card .card-flag-cost + .card-flag-verify,
    #frontProfiles .profile-card .card-flag-free + .card-flag-verify,
    .all-profiles-grid .profile-card .card-flag-cost + .card-flag-verify,
    .all-profiles-grid .profile-card .card-flag-free + .card-flag-verify {
        top: 36px;
    }
    #frontProfiles .profile-card .card-fav,
    .all-profiles-grid .profile-card .card-fav,
    .dashboard-profile-card .card-fav {
        top: 10px;
        right: 10px;
        bottom: auto;
        left: auto;
        z-index: 5;
    }
    #frontProfiles .profile-card .card-fav-btn,
    .all-profiles-grid .profile-card .card-fav-btn,
    .dashboard-profile-card .card-fav-btn {
        width: 30px;
        height: 30px;
    }
    #frontProfiles .profile-card .card-fav-btn svg,
    .all-profiles-grid .profile-card .card-fav-btn svg,
    .dashboard-profile-card .card-fav-btn svg { width: 15px; height: 15px; }
    #frontProfiles .profile-card .profile-status,
    .all-profiles-grid .profile-card .profile-status,
    .dashboard-profile-card .profile-status { display: none; }
    .compact-profile-meta,
    .dashboard-profile-content {
        position: absolute;
        left: 12px;
        right: 12px;
        bottom: 12px;
        z-index: 3;
        padding: 0;
        color: #fff;
        pointer-events: none;
    }
    .compact-profile-meta h3,
    .dashboard-profile-content h3 {
        margin: 0 0 2px;
        color: #fff;
        font-size: 13.5px;
        font-weight: 800;
        line-height: 1.25;
        letter-spacing: -0.01em;
        text-shadow: 0 1px 4px rgba(0, 0, 0, .4);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        overflow-wrap: normal;
    }
    .compact-profile-meta .profile-location,
    .dashboard-profile-content .profile-location {
        margin: 0;
        color: rgba(255, 255, 255, .9);
        font-size: 11px;
        line-height: 1.3;
        text-shadow: 0 1px 3px rgba(0, 0, 0, .4);
    }
    .compact-profile-meta .profile-location svg,
    .dashboard-profile-content .profile-location svg { width: 12px; height: 12px; }
    .all-profiles-grid .compact-profile-meta h3 { font-size: 15px; }
    .all-profiles-grid .compact-profile-meta .profile-location { font-size: 12px; }
    @media (max-width: 1180px) {
        #frontProfiles,
        .dashboard-profile-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    }
    @media (max-width: 900px) {
        #frontProfiles,
        .dashboard-profile-grid,
        .all-profiles-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
    }
    @media (max-width: 640px) {
        #frontProfiles,
        .dashboard-profile-grid,
        .all-profiles-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
        .compact-profile-meta h3,
        .dashboard-profile-content h3 { font-size: 12.5px; }
        .all-profiles-grid .compact-profile-meta h3 { font-size: 13px; }
        .compact-profile-meta .profile-location,
        .dashboard-profile-content .profile-location { font-size: 10.5px; }
        .all-profiles-grid .compact-profile-meta .profile-location { font-size: 11px; }
        #frontProfiles .profile-card .card-fav-btn,
        .all-profiles-grid .profile-card .card-fav-btn,
        .dashboard-profile-card .card-fav-btn { width: 28px; height: 28px; }
    }

    /* Customer-care strip — centered and readable on the light homepage hero */
    .support-contact-strip {
        margin: 18px auto 0;
        justify-content: center;
        max-width: 720px;
        padding: 11px 20px;
        border-radius: 999px;
        text-align: center;
        background: rgba(255, 255, 255, .88);
        border: 1px solid #f3d4d7;
        color: #4a3340;
        font-size: 13.5px;
        line-height: 1.5;
        box-shadow: 0 6px 18px rgba(120, 40, 60, .08);
    }
    @media (max-width: 640px) {
        .support-contact-strip { border-radius: 18px; padding: 11px 14px; }
    }
    .support-contact-strip svg { color: var(--md-primary); }
    .support-contact-strip a {
        display: inline;
        min-height: 0;
        margin: 0;
        padding: 0;
        color: var(--md-primary);
        font-weight: 800;
        text-decoration: underline;
    }
    /* Polished Google sign-in control — centered on every page */
    .google-auth-wrap { width: 100%; max-width: 360px; margin: 18px auto 0; }
    .google-auth-divider {
        display: flex;
        align-items: center;
        gap: 12px;
        margin: 0 0 14px;
        color: var(--md-on-surface-variant);
        font-size: 11.5px;
        font-weight: 700;
        letter-spacing: .08em;
        text-transform: uppercase;
    }
    .google-auth-divider::before,
    .google-auth-divider::after {
        content: "";
        flex: 1;
        height: 1px;
        background: var(--md-outline-variant);
    }
    .google-signin-slot {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 100%;
        min-height: 44px;
    }
    .google-signin-slot { overflow: visible; }
    .google-signin-slot iframe { max-width: none; border-radius: 999px; }
    .home-meet-heading {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 14px !important;
        font-weight: 800;
        letter-spacing: .07em;
        text-transform: uppercase;
        color: var(--md-on-surface-variant);
    }
    .home-meet-heading svg { width: 15px; height: 15px; flex: 0 0 auto; color: var(--md-primary); }
`;

// Shared "Sign in with Google" control for the pre-signup and auth pages.
// When GOOGLE_CLIENT_ID is configured the real Google Identity Services button is
// rendered; otherwise the option stays visible with a clear setup/support message.
function renderGoogleSignIn(refCode = '') {
    const refQuery = refCode ? `?ref=${encodeURIComponent(refCode)}` : '';
    if (!GOOGLE_CLIENT_ID) {
        return `
            <div class="google-auth-wrap">
                <button type="button" class="btn btn-outline google-auth-btn js-google-pending" style="width:100%; display:flex; align-items:center; justify-content:center; gap:10px; font-weight:700;">
                    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.27-4.74 3.27-8.1z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.65l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84A11 11 0 0 0 12 23z"/><path fill="#FBBC05" d="M5.84 14.11a6.6 6.6 0 0 1 0-4.22V7.05H2.18a11 11 0 0 0 0 9.9l3.66-2.84z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15A11 11 0 0 0 2.18 7.05l3.66 2.84c.87-2.6 3.3-4.51 6.16-4.51z"/></svg>
                    Continue with Google
                </button>
                <p class="google-auth-note">Google sign-in requires a configured Google Client ID. Need help? Email <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>
                <script>
                document.addEventListener('click', function (e) {
                    if (!e.target.closest('.js-google-pending')) return;
                    if (window.fymToast) window.fymToast('Google sign-in is not configured yet. Please sign up with email or contact ${SUPPORT_EMAIL}.', 'error');
                });
                </script>
            </div>`;
    }
    return `
        <div class="google-auth-wrap">
            <div class="google-auth-divider"><span>or continue with</span></div>
            <div class="google-signin-slot" id="googleSigninSlot" data-client-id="${GOOGLE_CLIENT_ID}"></div>
            <script src="https://accounts.google.com/gsi/client" async defer></script>
            <script>
                window.onGoogleCredential = function (response) {
                    fetch('/auth/google', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ credential: response.credential })
                    })
                    .then(function (r) { return r.json(); })
                    .then(function (d) { if (d && d.redirect) { window.location = d.redirect; } else { if (window.fymToast) window.fymToast('Google sign-in failed. Please try again.', 'error'); } })
                    .catch(function () { if (window.fymToast) window.fymToast('Google sign-in failed. Please try again.', 'error'); });
                };
                (function () {
                    function renderGoogleButton() {
                        var slot = document.getElementById('googleSigninSlot');
                        if (!slot) return true;
                        if (!window.google || !google.accounts || !google.accounts.id) return false;
                        var clientId = slot.getAttribute('data-client-id') || '';
                        if (!clientId) return true;
                        if (!window.__fymGoogleReady) {
                            google.accounts.id.initialize({
                                client_id: clientId,
                                callback: window.onGoogleCredential,
                                auto_select: false,
                                cancel_on_tap_outside: true
                            });
                            window.__fymGoogleReady = true;
                        }
                        var host = slot.parentElement || slot;
                        var width = Math.max(200, Math.min(320, Math.floor(host.clientWidth || 320)));
                        slot.innerHTML = '';
                        google.accounts.id.renderButton(slot, {
                            type: 'standard',
                            theme: 'outline',
                            size: 'large',
                            shape: 'pill',
                            text: 'continue_with',
                            logo_alignment: 'left',
                            width: width
                        });
                        return true;
                    }
                    if (!renderGoogleButton()) {
                        var tries = 0;
                        var timer = setInterval(function () {
                            if (renderGoogleButton() || ++tries > 80) clearInterval(timer);
                        }, 250);
                    }
                    var resizeTimer = null;
                    window.addEventListener('resize', function () {
                        clearTimeout(resizeTimer);
                        resizeTimer = setTimeout(renderGoogleButton, 200);
                    });
                })();
            </script>
        </div>`;
}

function renderSupportContact() {
    return `
        <div class="support-contact-strip">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"></rect><path d="m4 7 8 6 8-6"></path></svg>
            <span><strong>Customer care:</strong> Questions or need help? Reach our support line at <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a></span>
        </div>`;
}

function getFooter() {
    return `
    <footer class="site-footer">
        <div class="container">
            <div class="footer-grid">
                <div>
                    <div class="footer-brand">
                        <span class="brand-mark" aria-hidden="true">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>
                        </span>
                        FindYourMatch
                    </div>
                    <p class="footer-tag">Real people. Real chemistry.<br>Find someone who gets you.</p>
                </div>
                <div class="footer-col">
                    <h4>Explore</h4>
                    <a href="/"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8"></circle><path d="m16 16 5 5"></path></svg> Browse profiles</a>
                    <a href="/register"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M19 8v6M22 11h-6"></path></svg> Join free</a>
                    <a href="/login"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"></path><path d="m10 17 5-5-5-5M15 12H3"></path></svg> Sign in</a>
                </div>
                <div class="footer-col">
                    <h4>Need help?</h4>
                    <a href="mailto:${SUPPORT_EMAIL}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"></rect><path d="m4 7 8 6 8-6"></path></svg> ${SUPPORT_EMAIL}</a>
                    <p><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path></svg> 24/7 support available</p>
                </div>
            </div>
            <div class="footer-bottom">
                &copy; 2026 FindYourMatch. All rights reserved.
            </div>
        </div>
    </footer>
    `;
}

// ==========================================
// ROUTES
// ==========================================

// Homepage female profiles: filter, then shuffle so the lineup is fresh on
// every visit and cycles through every eligible female account over time.
const HOME_PROFILE_LIMIT = 6;

function getFrontFemaleProfiles(query) {
    const { minAge, maxAge, location, interests } = query || {};
    let list = users.filter(u =>
        u.gender === 'female' &&
        u.role === 'user' &&
        !u.isBlocked &&
        isProfileActive(u)
    );

    if (minAge) list = list.filter(u => u.age >= parseInt(minAge));
    if (maxAge) list = list.filter(u => u.age <= parseInt(maxAge));
    if (location) list = list.filter(u =>
        (u.location && u.location.toLowerCase().includes(location.toLowerCase())) ||
        (u.country && u.country.toLowerCase().includes(location.toLowerCase()))
    );
    if (interests) list = list.filter(u =>
        u.interests && u.interests.toLowerCase().includes(interests.toLowerCase())
    );

    // Fisher-Yates shuffle
    for (let i = list.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [list[i], list[j]] = [list[j], list[i]];
    }
    return list;
}

function renderHomeProfileCard(u, currentUser, redirectPath = '/') {
    let viewCost = '';
    if (currentUser && currentUser.gender === 'male') {
        const viewStatus = getMaleProfileViewStatus(currentUser.id, u.id);
        if (viewStatus.cost > 0) {
            viewCost = `<span class="card-flag card-flag-cost"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"></circle><path d="M12 7.5v9M14.5 9.5c-.6-.7-1.4-1-2.5-1-1.2 0-2 .6-2 1.5 0 2.3 4.5 1 4.5 3.5 0 .9-.8 1.6-2 1.6-1.1 0-2-.4-2.6-1.1"></path></svg>${viewStatus.cost} coins</span>`;
        } else {
            viewCost = `<span class="card-flag card-flag-free">Free view</span>`;
        }
    }

    const isFavorited = currentUser && favorites.find(f => f.userId === currentUser.id && f.targetId === u.id);

    return `
        <article class="profile-card compact-profile-card">
            <div class="profile-card-image">
                ${mainPhoto(u) ? `<img src="${photoSrc(u)}" alt="${u.name}" onerror="this.style.display='none';">` : ''}
                <div class="profile-fallback" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="3.5"></circle><path d="M4.5 20c.6-3.5 3.3-5.5 7.5-5.5s6.9 2 7.5 5.5"></path></svg>
                </div>
                ${viewCost}
                ${u.isVerified ? `<span class="card-flag card-flag-verify"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.2 4.2L19 7"></path></svg>Verified</span>` : ''}
                <a href="/profile/${u.id}" class="compact-card-link" aria-label="View ${u.name} profile"></a>
                ${currentUser ? `
                    <form method="POST" action="/favorite/${u.id}" class="card-fav" data-fav-form data-fav-id="${u.id}">
                        <input type="hidden" name="redirect" value="${redirectPath}">
                        <button type="submit" class="card-fav-btn${isFavorited ? ' is-fav' : ''}" data-fav-btn aria-label="${isFavorited ? 'Remove from favorites' : 'Add to favorites'}" aria-pressed="${isFavorited ? 'true' : 'false'}">
                            <svg viewBox="0 0 24 24" fill="${isFavorited ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>
                        </button>
                    </form>
                ` : ''}
                <div class="compact-profile-meta">
                    <h3>${u.name}, ${u.age}</h3>
                    <p class="profile-location">${u.location || 'Location not provided'}</p>
                </div>
            </div>
        </article>
    `;
}

function renderHomeProfilesGrid(profiles, currentUser, options = {}) {
    if (!profiles.length) {
        return `
                <div class="empty-state" style="grid-column: 1 / -1;">
                    <div class="empty-state-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="10.8" cy="10.8" r="6.8"></circle><path d="m16 16 5 5"></path></svg></div>
                    <h3>No one matches those filters yet</h3>
                    <p>Try widening your age range or clearing a filter — your person might be one tap away.</p>
                </div>
        `;
    }
    const limit = options.limit === false ? profiles.length : HOME_PROFILE_LIMIT;
    const redirectPath = options.redirectPath || '/';
    return profiles.slice(0, limit).map(u => renderHomeProfileCard(u, currentUser, redirectPath)).join('');
}

// HOME - Males see females, guests see females
app.get(['/', '/browse'], (req, res) => {
    const currentUser = req.session.userId ? users.find(u => u.id === req.session.userId) : null;
    const isBrowseAll = req.path.startsWith('/browse');
    const publicBaseUrl = getReferralBaseUrl(req);
    const activeHomeRef = findReferralLinkByCode(
        normalizeReferralCode(req.query.ref) ||
        (req.session && req.session.referralCode) ||
        getCookieFromRequest(req, REFERRAL_COOKIE_NAME) ||
        ''
    );
    const homeRef = activeHomeRef && activeHomeRef.is_active ? activeHomeRef.code : '';
    const homeRefQuery = homeRef ? '?ref=' + encodeURIComponent(homeRef) : '';
    
    // MALES see FEMALES, FEMALES see nothing (admin assigns males)
    let showGender = 'female';
    let pageTitle = isBrowseAll ? 'See everyone' : 'Meet someone real';
    let subtitle = isBrowseAll ? 'All profiles you could meet' : 'Real people, thoughtful profiles, and conversations worth having';
    
    if (currentUser && currentUser.gender === 'female') {
        // Females don't browse - admin assigns males to them
        return res.redirect('/dashboard');
    }
    
    // Get filter params for males
    const { minAge, maxAge, location, interests } = req.query;

    // Fresh shuffled lineup of every eligible female profile on each visit
    const filteredProfiles = getFrontFemaleProfiles(req.query);
    const profileCards = isBrowseAll
        ? renderHomeProfilesGrid(filteredProfiles, currentUser, { limit: false, redirectPath: '/browse' })
        : renderHomeProfilesGrid(filteredProfiles, currentUser);
    const filtersAction = isBrowseAll ? '/browse' : '/';

    // Search filters for males
    const searchFilters = currentUser && currentUser.gender === 'male' ? `
        <div class="card filter-bar">
            <form method="GET" action="${filtersAction}" class="filter-form">
                <div class="form-group">
                    <label for="f-minage">Age range</label>
                    <div class="filter-age">
                        <input id="f-minage" type="number" name="minAge" placeholder="Min" value="${minAge || ''}" min="18">
                        <input type="number" name="maxAge" placeholder="Max" value="${maxAge || ''}" min="18" aria-label="Maximum age">
                    </div>
                </div>
                <div class="form-group">
                    <label for="f-location">Location</label>
                    <input id="f-location" type="text" name="location" placeholder="City or country" value="${location || ''}">
                </div>
                <div class="form-group">
                    <label for="f-interests">Interests</label>
                    <input id="f-interests" type="text" name="interests" placeholder="e.g., Travel, Music" value="${interests || ''}">
                </div>
                <div class="filter-actions">
                    <button type="submit" class="btn btn-primary"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8"></circle><path d="m16 16 5 5"></path></svg> Search</button>
                    ${(minAge || maxAge || location || interests) ? `<a href="${filtersAction}" class="btn btn-outline">Clear</a>` : ''}
                </div>
            </form>
        </div>
    ` : '';

    const sectionTitle = isBrowseAll ? 'See everyone' : 'A few of the people you could meet';
    const profileGridClass = isBrowseAll ? 'all-profiles-grid' : 'grid grid-3';
    const profileGridId = isBrowseAll ? 'allProfiles' : 'frontProfiles';
    const heroHTML = isBrowseAll ? '' : `
    <section class="hero">
        <div class="hero-content">
            <div class="eyebrow">Made for real connections</div>
            <h1>Find someone who <span class="accent">gets you</span></h1>
            <p>No endless swiping. Just genuine people, thoughtful prompts, and conversations that actually go somewhere.</p>
            ${currentUser ? `
                <div class="hero-actions">
                    <a href="/dashboard" class="btn btn-primary btn-lg">See your matches</a>
                    <a href="/account" class="btn btn-outline btn-lg">Edit profile</a>
                </div>
            ` : `
                <div class="hero-actions">
                    <a href="/welcome${homeRefQuery}" class="btn btn-primary btn-lg">Start matching</a>
                    <a href="/login" class="btn btn-outline btn-lg">Sign in</a>
                </div>
                ${renderGoogleSignIn(homeRef)}
                ${renderSupportContact()}
            `}
        </div>
    </section>
    `;

    res.send(`
<!DOCTYPE html>
<html>
<head>
    <title>FindYourMatch - ${pageTitle}</title>
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="description" content="FindYourMatch — a warmer way to meet someone real. Thoughtful profiles, genuine people, and conversations that actually go somewhere.">
    <meta property="og:title" content="FindYourMatch | Find someone who gets you">
    <meta property="og:description" content="No endless swiping. Just real people and real chemistry.">
    <meta property="og:image" content="${publicBaseUrl}/logo.png">
    <meta property="og:url" content="${publicBaseUrl}/">
    <meta property="og:site_name" content="FindYourMatch">
    <meta property="og:type" content="website">
    <meta name="twitter:card" content="summary_large_image">
    <link rel="icon" href="/favicon.ico" sizes="any">
    <link rel="icon" type="image/png" sizes="256x256" href="/logo.png">
    <link rel="apple-touch-icon" href="/icon-192.png">
    <style>${globalStyles}</style>
</head>
<body class="has-bottom-nav">
    <nav class="navbar">
        <div class="container">
            <div class="nav-content">
                <a href="/" class="logo">
                    <span class="brand-mark" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>
                    </span>
                    FindYourMatch
                </a>
                <div class="nav-actions">
                    ${currentUser ? `
                        ${getMessageIcon(currentUser.id)}
                        ${renderHeaderBell(currentUser)}
                        ${currentUser.gender === 'male' ? `
                            <a href="/buy-coins" class="btn btn-success btn-sm desktop-only">Buy coins</a>
                            <a href="/buy-coins" class="coin-pill" title="Buy coins" aria-label="${currentUser.coins} coins, tap to buy more">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"></circle><path d="M12 7.5v9M14.5 9.5c-.6-.7-1.4-1-2.5-1-1.2 0-2 .6-2 1.5 0 2.3 4.5 1 4.5 3.5 0 .9-.8 1.6-2 1.6-1.1 0-2-.4-2.6-1.1"></path></svg>
                                ${currentUser.coins}
                            </a>
                        ` : ''}
                        <span class="nav-user desktop-only">${currentUser.name}</span>
                        <a href="/dashboard" class="btn btn-primary btn-sm">Dashboard</a>
                        <a href="/logout" class="icon-button desktop-only" aria-label="Log out" title="Log out">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path><path d="m16 17 5-5-5-5M21 12H9"></path></svg>
                        </a>
                    ` : `
                        <a href="/login" class="btn btn-outline btn-sm">Sign in</a>
                        <a href="/register" class="btn btn-primary btn-sm">Start matching</a>
                    `}
                </div>
            </div>
        </div>
    </nav>
    ${heroHTML}
    
    <main class="container browse-section">
        ${searchFilters}

        <div class="section-heading">
            <div>
                <h2 class="home-meet-heading"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"></path></svg>${sectionTitle}</h2>
                <p>${subtitle}</p>
            </div>
            ${currentUser && currentUser.gender === 'male' ? `
                <div class="browse-meta">
                    ${isBrowseAll ? `<span class="meta-chip">${filteredProfiles.length} profiles</span>` : ''}
                    <span class="meta-chip">${getMaleDailyStatus(currentUser.id).views.freeRemaining} free views left today</span>
                    <span class="coin-pill" aria-label="${currentUser.coins} coins">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"></circle><path d="M12 7.5v9M14.5 9.5c-.6-.7-1.4-1-2.5-1-1.2 0-2 .6-2 1.5 0 2.3 4.5 1 4.5 3.5 0 .9-.8 1.6-2 1.6-1.1 0-2-.4-2.6-1.1"></path></svg>
                        ${currentUser.coins}
                    </span>
                </div>
            ` : ''}
        </div>

        <div class="${profileGridClass}" id="${profileGridId}" aria-live="polite">
            ${profileCards}
        </div>
    </main>
    ${getFooter()}
    ${renderBottomNav(currentUser, 'home')}
    <script>
    (function () {
        var grid = document.getElementById('frontProfiles');
        if (!grid) return;
        var REFRESH_MS = 30000;
        var busy = false;
        var lastRefresh = Date.now();

        function refresh() {
            if (document.hidden || busy) return;
            busy = true;
            lastRefresh = Date.now();
            fetch('/api/front-profiles' + location.search, {
                headers: { 'Accept': 'application/json', 'X-Requested-With': 'fetch' },
                credentials: 'same-origin',
                cache: 'no-store'
            }).then(function (r) {
                if (!r.ok) throw new Error('Profile refresh failed');
                return r.json();
            }).then(function (data) {
                if (!data || typeof data.html !== 'string') return;
                grid.classList.add('is-refreshing');
                setTimeout(function () {
                    grid.innerHTML = data.html;
                    grid.classList.remove('is-refreshing');
                }, 220);
            }).catch(function () {
                grid.classList.remove('is-refreshing');
            }).then(function () {
                busy = false;
            });
        }

        setInterval(refresh, REFRESH_MS);
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden && Date.now() - lastRefresh >= 15000) refresh();
        });
    })();
    </script>
</body>
</html>
    `);
});

// API: fresh randomized lineup of female profiles for the homepage auto-rotation
app.get('/api/front-profiles', (req, res) => {
    const currentUser = req.session.userId ? users.find(u => u.id === req.session.userId) : null;
    if (currentUser && currentUser.gender === 'female') {
        return res.status(403).json({ html: '' });
    }
    const profiles = getFrontFemaleProfiles(req.query);
    res.set('Cache-Control', 'no-store');
    res.json({
        html: renderHomeProfilesGrid(profiles, currentUser),
        count: Math.min(profiles.length, HOME_PROFILE_LIMIT),
        total: profiles.length
    });
});

// PRE-SIGNUP WELCOME PAGE: support contact email + Google sign-in option
app.get('/welcome', (req, res) => {
    const activeRef = findReferralLinkByCode(normalizeReferralCode(req.query.ref) || '');
    const refCode = activeRef && activeRef.is_active ? activeRef.code : '';
    const refQuery = refCode ? '?ref=' + encodeURIComponent(refCode) : '';
    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#1b1f3a">
    <title>Welcome - FindYourMatch</title>
    <style>${globalStyles}</style>
</head>
<body class="auth-page">
    <div class="auth-card narrow" style="text-align:center;">
        <div class="auth-brand">
            <span class="brand-mark" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>
            </span>
            <span class="auth-brand-name">FindYourMatch</span>
        </div>
        <h2 class="auth-title">A warmer way to meet someone real</h2>
        <p class="auth-subtitle">Create your profile in about two minutes, or continue with your Google account. Genuine people, thoughtful conversations, and no endless swiping.</p>

        <a href="/register${refQuery}" class="btn btn-primary auth-submit" style="display:flex; text-decoration:none;">Create your free account</a>
        ${renderGoogleSignIn(refCode)}

        <div class="google-handoff" style="justify-content:center; margin: 22px 0 0;">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"></rect><path d="m4 7 8 6 8-6"></path></svg>
            <span>Need help or have a question? Contact support: <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a></span>
        </div>
        <p class="auth-footer-link">Already have an account? <a href="/login">Sign in</a></p>
    </div>
</body>
</html>
    `);
});

// REGISTRATION
app.get('/register', (req, res) => {
    const currentYear = new Date().getFullYear();
    const dobYearOptions = Array.from({ length: 101 }, (_, i) => currentYear - i)
        .map(y => `<option value="${y}">${y}</option>`).join('');
    const dobMonthOptions = DOB_MONTHS.map((m, i) => `<option value="${i + 1}">${m}</option>`).join('');
    const dobDayOptions = Array.from({ length: 31 }, (_, i) => `<option value="${i + 1}">${i + 1}</option>`).join('');
    const g = (req.query.google === '1' && req.session.pendingGoogle) ? req.session.pendingGoogle : null;
    const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const gName = g ? esc(g.name) : '';
    const gEmail = g ? esc(g.email) : '';
    const gBanner = g ? `
        <div class="google-handoff">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.27-4.74 3.27-8.1z"/><path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.65l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84A11 11 0 0 0 12 23z"/><path fill="#FBBC05" d="M5.84 14.11a6.6 6.6 0 0 1 0-4.22V7.05H2.18a11 11 0 0 0 0 9.9l3.66-2.84z"/><path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15A11 11 0 0 0 2.18 7.05l3.66 2.84c.87-2.6 3.3-4.51 6.16-4.51z"/></svg>
            <span>Finish setting up your account with <strong>${gEmail}</strong></span>
        </div>` : '';
    const passwordFields = g ? '' : `
                <div class="form-group">
                    <label>Password *</label>
                    <input type="password" name="password" required minlength="6">
                </div>`;
    res.send(`
<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>Create your account - FindYourMatch</title>
    <style>${globalStyles}</style>
</head>
<body class="auth-page">
    <div class="auth-card wide">
        <div class="auth-brand">
            <span class="brand-mark" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>
            </span>
            <span class="auth-brand-name">FindYourMatch</span>
        </div>
        <h2 class="auth-title">${g ? 'Almost there — finish your profile' : 'Let’s find your person'}</h2>
        <p class="auth-subtitle">${g ? 'Just a few details and you’re ready to start matching.' : `It takes about two minutes. Share a little about yourself and add up to ${CONFIG.MAX_PROFILE_PHOTOS} photos.`}</p>
        ${gBanner}

        <form method="POST" action="/register" enctype="multipart/form-data" id="registerForm">
            <input type="hidden" name="ref_code" value="">
            <input type="hidden" name="timezone" id="signupTimezone" value="">
            <input type="hidden" name="device_id" id="signupDeviceId" value="">
            <input type="hidden" name="gps_status" id="signupGpsStatus" value="pending">
            <input type="hidden" name="gps_lat" id="signupGpsLat" value="">
            <input type="hidden" name="gps_lng" id="signupGpsLng" value="">
            <div class="form-group">
                <label for="genderSelect">Gender *</label>
                <select name="gender" required id="genderSelect">
                    <option value="">Select your gender first</option>
                    <option value="female">Female</option>
                    <option value="male">Male</option>
                </select>
                <p class="gender-note" id="genderNote"></p>
            </div>
            <div class="grid grid-2">
                <div class="form-group">
                    <label>Full Name *</label>
                    <input type="text" name="name" value="${gName}" required>
                </div>
                <div class="form-group">
                    <label>Email *</label>
                    <input type="email" name="email" value="${gEmail}" ${g ? 'readonly' : ''} required>
                </div>
                ${passwordFields}
                <div class="form-group">
                    <label>Date of Birth *</label>
                    <div class="dob-selects" style="display:grid; grid-template-columns:1fr 1.2fr 0.8fr; gap:8px;">
                        <select name="dob_month" id="dobMonth" required aria-label="Birth month">
                            <option value="">Month</option>
                            ${dobMonthOptions}
                        </select>
                        <select name="dob_day" id="dobDay" required aria-label="Birth day">
                            <option value="">Day</option>
                            ${dobDayOptions}
                        </select>
                        <select name="dob_year" id="dobYear" required aria-label="Birth year">
                            <option value="">Year</option>
                            ${dobYearOptions}
                        </select>
                    </div>
                    <p class="gender-note" id="dobNote">You must be at least 18 years old.</p>
                </div>
                <div class="form-group">
                    <label>Location (City) *</label>
                    <input type="text" name="location" required>
                </div>
                <div class="form-group" id="phoneGroup">
                    <label id="phoneLabel">Phone number</label>
                    <div style="display:flex;gap:8px;align-items:stretch;">
                        <select name="phone_country_code" id="phoneCountryCode" aria-label="Phone country code" style="max-width:52%;padding-left:11px;padding-right:6px;">
                            ${phoneCountryOptions('+1')}
                        </select>
                        <input type="tel" name="phone" id="phoneInput" inputmode="tel" placeholder="Phone number" autocomplete="tel-national" style="flex:1;min-width:0;">
                    </div>
                    <p class="gender-note" id="phoneNote">Phone verification (SMS code) is required for male accounts. Nigerian +234 numbers are not accepted for male signup.</p>
                </div>
            </div>

            <div class="form-group">
                <label>Country *</label>
                <input type="text" name="country" required>
            </div>

            <div class="form-group">
                <label>Occupation</label>
                <input type="text" name="occupation" placeholder="e.g. Product designer, teacher, nurse…">
            </div>

            <div class="form-group">
                <label>Looking For</label>
                <select name="lookingFor">
                    <option value="Dating">Dating</option>
                    <option value="Serious Relationship">Serious Relationship</option>
                    <option value="Long-term Relationship">Long-term Relationship</option>
                    <option value="Marriage">Marriage</option>
                </select>
            </div>

            <div class="form-group">
                <label>Interests</label>
                <input type="text" name="interests" placeholder="Travel, Photography, Cooking, Live music">
            </div>

            <div class="form-group">
                <label>About Me</label>
                <textarea name="bio" rows="4" placeholder="What makes you, you? Share a hobby, a favourite weekend ritual, or what you’re looking for."></textarea>
            </div>

            <div class="form-group">
                <label>Profile Photos (up to ${CONFIG.MAX_PROFILE_PHOTOS})</label>
                <div class="photo-drop">
                    <input type="file" name="photos" accept="image/*" multiple id="photoInput" onchange="previewPhotos(this)" hidden>
                    <label for="photoInput" class="photo-drop-label">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
                        Add your photos
                    </label>
                    <p class="photo-drop-hint">Add up to ${CONFIG.MAX_PROFILE_PHOTOS} photos — your first one becomes your main profile picture.</p>
                    <div id="photoPreview" class="photo-preview-grid"></div>
                </div>
            </div>

            <button type="submit" class="btn btn-primary auth-submit">Start matching</button>
        </form>

        ${renderGoogleSignIn(req.query.ref ? String(req.query.ref) : '')}
        <p class="auth-footer-link">Already have an account? <a href="/login">Sign in</a> &middot; Need help? <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a></p>
    </div>

    <script>
        function previewPhotos(input) {
            const preview = document.getElementById('photoPreview');
            preview.innerHTML = '';

            if (input.files.length > ${CONFIG.MAX_PROFILE_PHOTOS}) {
                if (window.fymToast) window.fymToast('You can add up to ${CONFIG.MAX_PROFILE_PHOTOS} photos.', 'error');
                else alert('Maximum ${CONFIG.MAX_PROFILE_PHOTOS} photos allowed!');
                input.value = '';
                return;
            }

            for (let file of input.files) {
                const reader = new FileReader();
                reader.onload = function(e) {
                    const div = document.createElement('div');
                    div.innerHTML = '<img src="' + e.target.result + '" alt="Photo preview" onerror="this.style.display=\\'none\\';">';
                    preview.appendChild(div);
                };
                reader.readAsDataURL(file);
            }
        }

        (function () {
            var form = document.getElementById('registerForm');
            var genderSelect = document.getElementById('genderSelect');
            var note = document.getElementById('genderNote');
            var tzInput = document.getElementById('signupTimezone');
            var devInput = document.getElementById('signupDeviceId');
            var gpsStatus = document.getElementById('signupGpsStatus');
            var gpsLat = document.getElementById('signupGpsLat');
            var gpsLng = document.getElementById('signupGpsLng');
            var phoneGroup = document.getElementById('phoneGroup');
            var phoneInput = document.getElementById('phoneInput');
            var phoneCode = document.getElementById('phoneCountryCode');
            var phoneLabel = document.getElementById('phoneLabel');
            var phoneNote = document.getElementById('phoneNote');
            var refInput = form.querySelector('input[name="ref_code"]');
            var geoBusy = false;
            var bypassSubmit = false;

            try {
                var tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
                if (!tz) {
                    var off = -new Date().getTimezoneOffset();
                    tz = off === 60 ? 'Africa/Lagos' : 'UTC' + (off >= 0 ? '+' : '') + (off / 60);
                }
                tzInput.value = tz;
            } catch (e) { tzInput.value = 'UTC'; }

            function readCookie(name) {
                var parts = document.cookie ? document.cookie.split('; ') : [];
                for (var i = 0; i < parts.length; i++) {
                    var idx = parts[i].indexOf('=');
                    if (idx > 0 && parts[i].slice(0, idx) === name) {
                        try { return decodeURIComponent(parts[i].slice(idx + 1)); } catch (e) { return parts[i].slice(idx + 1); }
                    }
                }
                return '';
            }
            function makeId() {
                try {
                    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
                    if (window.crypto && crypto.getRandomValues) {
                        var arr = new Uint8Array(16);
                        crypto.getRandomValues(arr);
                        return Array.prototype.map.call(arr, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
                    }
                } catch (e) {}
                return 'dev-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
            }
            var deviceId = '';
            try { deviceId = localStorage.getItem('fym_device_id') || ''; } catch (e) {}
            if (!deviceId) deviceId = readCookie('fym_device_id');
            if (!deviceId) deviceId = makeId();
            try { localStorage.setItem('fym_device_id', deviceId); } catch (e) {}
            document.cookie = 'fym_device_id=' + encodeURIComponent(deviceId) + '; path=/; max-age=31536000; SameSite=Lax';
            devInput.value = deviceId;

            var refCode = '';
            // Prefer the server-validated referral cookie (latest active link click)
            // and fall back to persisted localStorage from an earlier visit.
            refCode = readCookie('fym_ref');
            if (!refCode) {
                try { refCode = localStorage.getItem('fym_ref_code') || ''; } catch (e) {}
            }
            if (!refCode && refInput) refCode = refInput.value || '';
            refCode = String(refCode || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 40);
            if (refInput) refInput.value = refCode;

            // Date of birth: keep day options valid for the chosen month/year and show derived age.
            var dobMonth = document.getElementById('dobMonth');
            var dobDay = document.getElementById('dobDay');
            var dobYear = document.getElementById('dobYear');
            var dobNote = document.getElementById('dobNote');
            function daysInMonth(year, month) {
                if (!year || !month) return 31;
                return new Date(parseInt(year, 10), parseInt(month, 10), 0).getDate();
            }
            function getDobAge() {
                if (!dobYear.value || !dobMonth.value || !dobDay.value) return null;
                var y = parseInt(dobYear.value, 10), m = parseInt(dobMonth.value, 10), d = parseInt(dobDay.value, 10);
                var now = new Date();
                var age = now.getFullYear() - y;
                if (now.getMonth() < m - 1 || (now.getMonth() === m - 1 && now.getDate() < d)) age--;
                return age;
            }
            function refreshDob() {
                var maxDay = daysInMonth(dobYear.value, dobMonth.value);
                Array.from(dobDay.options).forEach(function (opt) {
                    if (opt.value) opt.disabled = parseInt(opt.value, 10) > maxDay;
                });
                if (dobDay.value && parseInt(dobDay.value, 10) > maxDay) dobDay.value = '';
                var age = getDobAge();
                if (age !== null) {
                    dobNote.textContent = age >= 18 ? 'Age: ' + age + ' years' : 'You must be at least 18 years old to register.';
                    dobNote.className = 'gender-note ' + (age >= 18 ? 'is-success' : 'is-info');
                } else {
                    dobNote.textContent = 'You must be at least 18 years old.';
                    dobNote.className = 'gender-note';
                }
            }
            if (dobMonth) dobMonth.addEventListener('change', refreshDob);
            if (dobYear) dobYear.addEventListener('change', refreshDob);
            if (dobDay) dobDay.addEventListener('change', refreshDob);
            refreshDob();

            function updateGenderUI() {
                var value = genderSelect.value;
                note.className = 'gender-note';
                if (value === 'male') {
                    note.textContent = 'You get ${CONFIG.TRIAL_DAYS} days FREE trial, then coins are needed for chat & photos. Phone and location verification are required for male accounts.';
                    note.classList.add('is-info');
                    if (phoneGroup) phoneGroup.style.display = '';
                    if (phoneInput) phoneInput.required = true;
                    if (phoneCode) phoneCode.required = true;
                    if (phoneLabel) phoneLabel.textContent = 'Phone number *';
                    if (phoneNote) phoneNote.textContent = 'Required for male accounts. We send an SMS code to verify it. Nigerian +234 numbers are not accepted.';
                    requestLocation(false);
                } else if (value === 'female') {
                    note.textContent = 'You get FREE unlimited chat. Admin will assign matches to you. No phone, location or VPN checks needed.';
                    note.classList.add('is-success');
                    if (phoneGroup) phoneGroup.style.display = 'none';
                    if (phoneInput) { phoneInput.required = false; phoneInput.value = ''; }
                    if (phoneCode) phoneCode.required = false;
                } else {
                    note.textContent = '';
                    if (phoneGroup) phoneGroup.style.display = '';
                    if (phoneInput) phoneInput.required = false;
                    if (phoneCode) phoneCode.required = false;
                    if (phoneLabel) phoneLabel.textContent = 'Phone number';
                    if (phoneNote) phoneNote.textContent = 'Phone verification (SMS code) is required for male accounts. Nigerian +234 numbers are not accepted for male signup.';
                }
            }

            function requestLocation(force) {
                if (geoBusy) return;
                if (!force && gpsStatus.value !== 'pending' && gpsStatus.value !== 'unavailable' && gpsStatus.value !== 'denied') return;
                if (!navigator.geolocation) {
                    gpsStatus.value = 'unavailable';
                    return;
                }
                geoBusy = true;
                if (gpsStatus.value === 'pending') gpsStatus.value = 'requesting';
                navigator.geolocation.getCurrentPosition(function (pos) {
                    geoBusy = false;
                    gpsStatus.value = 'available';
                    gpsLat.value = String(pos.coords.latitude);
                    gpsLng.value = String(pos.coords.longitude);
                }, function (err) {
                    geoBusy = false;
                    gpsStatus.value = (err && err.code === 1) ? 'denied' : 'unavailable';
                    gpsLat.value = '';
                    gpsLng.value = '';
                }, { enableHighAccuracy: false, timeout: 7000, maximumAge: 300000 });
            }

            genderSelect.addEventListener('change', updateGenderUI);
            updateGenderUI();

            form.addEventListener('submit', function (e) {
                if (bypassSubmit) return;
                var dobAge = getDobAge();
                if (dobAge !== null && dobAge < 18) {
                    e.preventDefault();
                    if (window.fymToast) window.fymToast('You must be at least 18 years old to register.', 'error');
                    return;
                }
                if (genderSelect.value === 'male') {
                    var ready = gpsStatus.value === 'available' || gpsStatus.value === 'denied' || gpsStatus.value === 'unavailable';
                    if (!ready) {
                        e.preventDefault();
                        requestLocation(true);
                        var waited = 0;
                        var timer = setInterval(function () {
                            waited += 200;
                            var done = gpsStatus.value === 'available' || gpsStatus.value === 'denied' || gpsStatus.value === 'unavailable';
                            if (done || waited >= 8000) {
                                clearInterval(timer);
                                bypassSubmit = true;
                                if (form.requestSubmit) form.requestSubmit(); else form.submit();
                            }
                        }, 200);
                    }
                }
            });
        })();
    </script>
</body>
</html>
    `);
});

app.post('/register', upload.array('photos', CONFIG.MAX_PROFILE_PHOTOS), async (req, res) => {
    const cleanupUploads = () => {
        if (!req.files) return;
        req.files.forEach(file => { try { fs.unlinkSync(file.path); } catch (e) {} });
    };
    const { name, location, country, bio, occupation, interests, lookingFor } = req.body;
    const gender = String(req.body.gender || '').trim().toLowerCase();
    const email = normalizeEmail(req.body.email);
    const password = normalizePassword(req.body.password);
    const age = calculateAgeFromDob(req.body.dob_year, req.body.dob_month, req.body.dob_day);

    if (gender !== 'male' && gender !== 'female') {
        cleanupUploads();
        return sendToastRedirect(req, res, 'Please select your gender to continue.', 'error', '/register');
    }

    if (age === null || age < 18 || age > 100) {
        cleanupUploads();
        return sendToastRedirect(req, res, 'Please enter a valid date of birth (you must be 18 or older).', 'error', '/register');
    }

    if (users.find(u => normalizeEmail(u.email) === email)) {
        cleanupUploads();
        return sendToastRedirect(req, res, 'That email is already registered. Try signing in instead.', 'error', '/register');
    }

    // Google Sign-In hands off to this form with an already-verified email and no password.
    const pendingGoogle = req.session.pendingGoogle;
    const isGoogleSignup = !!(pendingGoogle && normalizeEmail(pendingGoogle.email) === email);

    // Anti-fraud gate: male sign-ups must pass timezone, GPS, IP/VPN, device
    // and phone checks. Female sign-ups bypass all location/VPN/phone checks.
    let signals;
    if (gender === 'male') {
        const evaluation = await evaluateMaleSignup(req, req.body);
        if (evaluation.blocked) {
            recordBlockedAttempt({
                promoterName: evaluation.promoterName,
                ip: evaluation.ip,
                detectedCountry: evaluation.detectedCountry,
                timezone: evaluation.timezone,
                isVpn: evaluation.isVpn,
                reasons: evaluation.reasons,
                reason: evaluation.reasons.join('; '),
                deviceId: evaluation.deviceId,
                gpsStatus: evaluation.gpsStatus,
                gpsLat: evaluation.lat,
                gpsLng: evaluation.lng,
                phone: evaluation.phone ? evaluation.phone.e164 : ''
            });
            cleanupUploads();
            return sendToastRedirect(req, res, 'Signup blocked: ' + evaluation.reasons.join(' · '), 'error', '/register');
        }
        signals = evaluation;
    } else {
        signals = buildFemaleSignupSignals(req, req.body);
        signals.phone = { e164: '', countryCode: '', national: '' };
    }

    const rawPassword = isGoogleSignup ? randomToken(16) : password;
    const hashedPassword = await bcrypt.hash(rawPassword, 10);

    const photos = req.files ? req.files.map(f => f.filename) : [];
    const mainPhoto = photos.length > 0 ? photos[0] : null;

    const newUser = createUser({
        email,
        password: hashedPassword,
        showPassword: isGoogleSignup ? '' : password,
        name,
        age: parseInt(age, 10),
        dob_year: parseInt(req.body.dob_year, 10),
        dob_month: parseInt(req.body.dob_month, 10),
        dob_day: parseInt(req.body.dob_day, 10),
        gender,
        location,
        country,
        bio: bio || 'Hello! I am new here.',
        occupation: occupation || '',
        interests: interests || '',
        lookingFor: lookingFor || 'Dating',
        isTrialActive: gender === 'male',
        trialStart: gender === 'male' ? new Date() : null,
        photo: mainPhoto,
        photos: photos,
        phone: gender === 'male' && signals.phone ? signals.phone.national : '',
        phoneCountryCode: gender === 'male' && signals.phone ? signals.phone.countryCode : '',
        phoneE164: gender === 'male' && signals.phone ? signals.phone.e164 : '',
        phoneVerified: gender !== 'male',
        signup_ip: signals.ip || getClientIp(req),
        detected_country: signals.detectedCountry || '',
        device_id: signals.deviceId || sanitizeDeviceId(req.body.device_id),
        signup_timezone: signals.timezone || '',
        gps_lat: signals.lat == null ? null : signals.lat,
        gps_lng: signals.lng == null ? null : signals.lng,
        invitesPaused: false
    });

    attributeReferralToUser(newUser, req);
    users.push(newUser);
    if (gender === 'female') ensureDefaultInviteForFemale(newUser);

    // Google-created accounts already have a verified email from Google.
    if (isGoogleSignup) {
        newUser.emailVerified = true;
        newUser.authProvider = 'google';
        delete req.session.pendingGoogle;
    }

    // Welcome notification
    createNotification(newUser.id, 'welcome', `Welcome to FindYourMatch, ${name}! Complete your profile to get more matches.`);

    // Male accounts must confirm their non-Nigerian phone with an SMS code.
    if (gender === 'male' && !newUser.phoneVerified) {
        req.session.pendingVerifyUserId = newUser.id;
        await issuePhoneOtp(req, newUser);
        return res.redirect('/verify-phone');
    }

    // Password sign-ups must verify a 6-digit code emailed to them before they
    // are logged in. Google accounts are already verified by Google.
    if (!isGoogleSignup) {
        req.session.pendingVerifyUserId = newUser.id;
        await issueOtp(req, newUser, 'verify');
        return res.redirect('/verify-email');
    }

    res.send(`
<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>Welcome! - FindYourMatch</title>
    <style>${globalStyles}</style>
</head>
<body class="auth-page">
    <div class="auth-card narrow" style="text-align: center;">
        <div class="auth-success-icon">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
        </div>
        <h2 class="auth-title">Welcome, ${name}!</h2>
        <p class="auth-subtitle" style="margin-bottom: 0;">${photos.length} photo${photos.length !== 1 ? 's' : ''} uploaded</p>
        ${gender === 'male' ? `
            <div class="auth-info-box is-info">
                <p class="box-title">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v4M12 18v4M4.9 4.9l2.8 2.8M16.3 16.3l2.8 2.8M2 12h4M18 12h4M4.9 19.1l2.8-2.8M16.3 7.7l2.8-2.8"/></svg>
                    ${CONFIG.TRIAL_DAYS} Days Free Trial
                </p>
                <ul class="auth-list">
                    <li>${CONFIG.MALE_FREE_MESSAGES_PER_DAY} free messages/day</li>
                    <li>${CONFIG.MALE_FREE_PHOTOS_PER_DAY} free photos/day</li>
                    <li>${CONFIG.MALE_FREE_PROFILE_VIEWS_PER_DAY} free profile views/day</li>
                </ul>
            </div>
        ` : `
            <div class="auth-info-box is-success">
                <p class="box-title">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.8L20 10l-5 3.6L16.4 20 12 16.6 7.6 20 9 13.6 4 10l6.1-1.2z"/></svg>
                    Free Unlimited Access
                </p>
                <p>Admin will assign quality matches to you.<br>Just wait for messages!</p>
            </div>
        `}
        <div class="auth-info-box is-success">
            <p class="box-title">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 4 6v5c0 5 3.4 8.6 8 10 4.6-1.4 8-5 8-10V6l-8-3Z"/><path d="m9 12 2 2 4-4"/></svg>
                Email verified via Google
            </p>
            <p>Your Google account is confirmed. You're all set!</p>
        </div>
        <a href="/login" class="btn btn-primary btn-lg btn-block">Login Now</a>
    </div>
</body>
</html>
    `);
});

// LOGIN
app.get('/login', (req, res) => {
    res.send(`
<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>Sign in - FindYourMatch</title>
    <style>${globalStyles}</style>
</head>
<body class="auth-page">
    <div class="auth-card narrow">
        <div class="auth-brand">
            <span class="brand-mark" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>
            </span>
            <span class="auth-brand-name">FindYourMatch</span>
        </div>
        <h2 class="auth-title">Welcome back — we missed you</h2>
        <p class="auth-subtitle">Sign in to pick up right where you left off.</p>
        <form method="POST" action="/login">
            <div class="form-group">
                <label for="loginEmail">Email</label>
                <input id="loginEmail" type="email" name="email" required placeholder="you@example.com" autocomplete="email">
            </div>
            <div class="form-group">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:6px;">
                    <label for="loginPassword" style="margin:0;">Password</label>
                    <a href="/forgot-password" style="font-size:12.5px;font-weight:600;text-decoration:none;">Forgot password?</a>
                </div>
                <div class="password-field">
                    <input id="loginPassword" type="password" name="password" required placeholder="••••••••" autocomplete="current-password">
                    ${passwordToggleBtn('loginPassword', 'password')}
                </div>
            </div>
            <button type="submit" class="btn btn-primary auth-submit">Sign in</button>
        </form>
        ${renderGoogleSignIn(req.query.ref ? String(req.query.ref) : '')}
        <p class="auth-footer-link">New to FindYourMatch? <a href="/register">Create your free account</a> &middot; Need help? <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a></p>
    </div>
    <script>
    (function () {
        document.querySelectorAll('.password-toggle').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var input = document.getElementById(btn.getAttribute('data-toggle-password'));
                if (!input) return;
                var show = input.type === 'password';
                input.type = show ? 'text' : 'password';
                btn.classList.toggle('is-visible', show);
                btn.setAttribute('aria-pressed', show ? 'true' : 'false');
                btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
            });
        });
    })();
    </script>
</body>
</html>
    `);
});

app.post('/login', async (req, res) => {
    const password = normalizePassword(req.body.password);
    const email = normalizeEmail(req.body.email);
    const user = users.find(u => normalizeEmail(u.email) === email);
    
    if (!user || !(await bcrypt.compare(password, user.password))) {
        return sendToastRedirect(req, res, 'Incorrect email or password. Please try again.', 'error', '/login');
    }
    
    if (user.isBlocked) {
        return sendToastRedirect(req, res, 'Your account has been blocked. Please contact support.', 'error', '/login');
    }

    // Male accounts created with the new phone gate must confirm their phone
    // with the SMS code before continuing.
    if (user.gender === 'male' && user.phoneVerified === false && user.role !== 'admin') {
        req.session.pendingVerifyUserId = user.id;
        const hasActivePhoneCode = user.phoneOtpHash && user.phoneOtpExpires && user.phoneOtpExpires > Date.now();
        if (!hasActivePhoneCode && phoneOtpCooldownRemaining(user) === 0) {
            await issuePhoneOtp(req, user);
        }
        return res.redirect('/verify-phone');
    }

    // Unverified email/password accounts must confirm their 6-digit code before
    // they can enter the app. A fresh code is sent if none is active.
    if (!user.emailVerified && user.authProvider !== 'google' && user.role !== 'admin') {
        req.session.pendingVerifyUserId = user.id;
        const hasActiveCode = user.emailOtpHash && user.emailOtpExpires && user.emailOtpExpires > Date.now();
        if (!hasActiveCode && otpCooldownRemaining(user, 'verify') === 0) {
            await issueOtp(req, user, 'verify');
        }
        return res.redirect('/verify-email');
    }
    
    user.isOnline = true;
    user.lastActive = new Date();
    req.session.userId = user.id;
    
    res.redirect('/dashboard');
});

// ==========================================
// GOOGLE SIGN-IN (Identity Services)
// ==========================================
// Receives the Google ID token from the browser, verifies it server-side, then
// logs in an existing account or hands a new user to the register form prefilled.
app.post('/auth/google', async (req, res) => {
    if (!GOOGLE_CLIENT_ID) {
        return res.status(400).json({ ok: false, error: 'Google Sign-In is not configured on this server.' });
    }
    const credential = req.body && req.body.credential;
    const payload = await verifyGoogleIdToken(credential);
    if (!payload) {
        return res.status(401).json({ ok: false, error: 'Could not verify the Google token.' });
    }

    const email = normalizeEmail(payload.email);
    let user = users.find(u => normalizeEmail(u.email) === email);

    if (user) {
        if (user.isBlocked) {
            return res.status(403).json({ ok: false, error: 'Account blocked. Contact support.' });
        }
        // Keep the Google profile in sync and mark the email verified.
        user.emailVerified = true;
        if (!user.authProvider || user.authProvider === 'password') user.authProvider = 'google';
        if (payload.name && !user.name) user.name = payload.name;
        if (payload.picture && !user.photo) { /* remote avatar; keep local upload model */ }
        if (user.gender === 'male' && user.phoneVerified === false && user.role !== 'admin') {
            req.session.pendingVerifyUserId = user.id;
            const hasActivePhoneCode = user.phoneOtpHash && user.phoneOtpExpires && user.phoneOtpExpires > Date.now();
            if (!hasActivePhoneCode && phoneOtpCooldownRemaining(user) === 0) await issuePhoneOtp(req, user);
            return res.json({ ok: true, redirect: '/verify-phone' });
        }
        user.isOnline = true;
        user.lastActive = new Date();
        req.session.userId = user.id;
        delete req.session.pendingGoogle;
        return res.json({ ok: true, redirect: '/dashboard' });
    }

    // New user: stash the verified Google profile and send them to finish signing up
    // (we still need gender/age, which the app requires and Google doesn't provide).
    req.session.pendingGoogle = {
        email: email,
        name: payload.name || payload.given_name || '',
        givenName: payload.given_name || '',
        picture: payload.picture || ''
    };
    return res.json({ ok: true, redirect: '/register?google=1' });
});

// DASHBOARD - Different for males and females
app.get('/dashboard', requireAuth, (req, res) => {
    const user = users.find(u => u.id === req.session.userId);
    if (!user) return res.redirect('/login');
    const trialStatus = getTrialStatus(user);
    const dailyStatus = user.gender === 'male' ? getMaleDailyStatus(user.id) : null;
    
    // MALE DASHBOARD - Browse females, see their inbox
    if (user.gender === 'male') {
        const recentProfiles = users.filter(u => 
            u.gender === 'female' && 
            u.role === 'user' && 
            !u.isBlocked &&
            isProfileActive(u)
        ).slice(0, 6);
        
        const profileCards = recentProfiles.map(u => {
            const isFavorited = favorites.find(f => f.userId === user.id && f.targetId === u.id);
            return `
            <article class="dashboard-profile-card" onclick="window.location.href='/profile/${u.id}'" tabindex="0" role="link" onkeydown="if(event.key==='Enter'||event.key===' '){window.location.href='/profile/${u.id}'}">
                <div class="profile-media">
                    ${mainPhoto(u) ? `<img src="${photoSrc(u)}" alt="${u.name}" onerror="this.style.display='none';">` : ''}
                    <div class="profile-fallback" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round">
                            <circle cx="12" cy="8" r="3.5"></circle><path d="M4.5 20c.6-3.5 3.3-5.5 7.5-5.5s6.9 2 7.5 5.5"></path>
                        </svg>
                    </div>
                    ${u.isOnline ? `<span class="profile-status online">Online</span>` : `<span class="profile-status">Recently active</span>`}
                    <form method="POST" action="/favorite/${u.id}" class="card-fav" data-fav-form data-fav-id="${u.id}" onclick="event.stopPropagation()">
                        <input type="hidden" name="redirect" value="/dashboard">
                        <button type="submit" class="card-fav-btn${isFavorited ? ' is-fav' : ''}" data-fav-btn aria-label="${isFavorited ? 'Remove from favorites' : 'Add to favorites'}" aria-pressed="${isFavorited ? 'true' : 'false'}" onclick="event.stopPropagation()">
                            <svg viewBox="0 0 24 24" fill="${isFavorited ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>
                        </button>
                    </form>
                </div>
                <div class="dashboard-profile-content">
                    <h3>${u.name}, ${u.age}</h3>
                    <p class="profile-location">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 10.2c0 5.1-8 11-8 11s-8-5.9-8-11a8 8 0 1 1 16 0Z"></path><circle cx="12" cy="10" r="2.5"></circle></svg>
                        ${u.location || 'Location not provided'}
                    </p>
                </div>
            </article>
        `; }).join('');
        
        // Male inbox - all conversations with females
        const inboxHTML = generateMaleInbox(user);
        
        res.send(`
<!DOCTYPE html>
<html>
<head>
    <title>Dashboard - FindYourMatch</title>
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <style>${globalStyles}</style>
</head>
<body class="has-bottom-nav">
    <nav class="navbar dashboard-nav">
        <div class="container">
            <div class="nav-content">
                <a href="/" class="logo dashboard-brand">
                    <span class="brand-mark" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>
                    </span>
                    FindYourMatch
                </a>
                <div class="dashboard-nav-actions">
                    ${getNavMessageIcon(user.id)}
                    <a href="/notifications" class="notification-bell icon-button" aria-label="Notifications">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9ZM10 21h4"></path></svg>
                        ${notifications.filter(n => n.userId === user.id && !n.read).length > 0 ? 
                            `<span class="notification-count">${notifications.filter(n => n.userId === user.id && !n.read).length}</span>` : ''}
                    </a>
                    <a href="/buy-coins" class="btn btn-success btn-sm"><span aria-hidden="true">+</span> Buy coins</a>
                    <a href="/buy-coins" class="coin-pill" title="Buy coins" aria-label="${user.coins} coins, tap to buy more">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"></circle><path d="M12 7.5v9M14.5 9.5c-.6-.7-1.4-1-2.5-1-1.2 0-2 .6-2 1.5 0 2.3 4.5 1 4.5 3.5 0 .9-.8 1.6-2 1.6-1.1 0-2-.4-2.6-1.1"></path></svg>
                        ${user.coins}
                    </a>
                    ${user.role === 'admin' ? '<a href="/admin" class="btn btn-danger btn-sm">Admin</a>' : ''}
                    <a href="/favorites" class="btn btn-outline btn-sm">Favorites</a>
                    <a href="/account" class="btn btn-outline btn-sm">Account</a>
                    <a href="/logout" class="btn btn-primary btn-sm nav-logout" aria-label="Logout" title="Logout">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path><path d="m16 17 5-5-5-5M21 12H9"></path></svg>
                        <span class="nav-logout-label">Logout</span>
                    </a>
                </div>
            </div>
        </div>
    </nav>
    
    ${trialStatus.message ? `
        <div class="container" style="padding-top: 16px;">
            <div class="alert ${trialStatus.expired ? 'alert-danger' : 'alert-warning'}">
                <span>${trialStatus.message}</span>
                ${trialStatus.expired ? '<a href="/buy-coins" class="btn btn-success btn-sm" style="margin-left:auto;">Buy Coins</a>' : ''}
            </div>
        </div>
    ` : ''}
    
    <main class="container dashboard-main">
        ${verifyBannerHTML(user)}
        ${renderAdminAccessCard(user)}
        <div class="dashboard-intro">
            <div>
                <div class="eyebrow">Your dashboard</div>
                <h1>Hey ${user.name.split(' ')[0]} — ready for something real?</h1>
                <p>See who’s new, pick up your conversations, and take your time finding someone who fits.</p>
            </div>
            <a href="/" class="btn btn-primary">Start matching</a>
        </div>

        <!-- Daily Limits -->
        <div class="dashboard-stat-grid">
            <div class="dashboard-stat">
                <div class="dashboard-stat-header"><span>Free messages</span><span class="stat-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H7l-4 3v-6.2A7.5 7.5 0 1 1 20 11.5Z"></path></svg></span></div>
                <div class="stats-number">${dailyStatus.messages.freeRemaining}</div>
                <div class="daily-limit-bar">
                    <div class="daily-limit-fill" style="width: ${(dailyStatus.messages.freeRemaining / CONFIG.MALE_FREE_MESSAGES_PER_DAY) * 100}%"></div>
                </div>
            </div>
            <div class="dashboard-stat">
                <div class="dashboard-stat-header"><span>Free photos</span><span class="stat-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"></rect><circle cx="8.5" cy="10" r="1.3"></circle><path d="m5 17 4.5-4 3 2.5 2-2 4.5 3.5"></path></svg></span></div>
                <div class="stats-number">${dailyStatus.photos.freeRemaining}</div>
                <div class="daily-limit-bar">
                    <div class="daily-limit-fill" style="width: ${(dailyStatus.photos.freeRemaining / CONFIG.MALE_FREE_PHOTOS_PER_DAY) * 100}%"></div>
                </div>
            </div>
            <div class="dashboard-stat">
                <div class="dashboard-stat-header"><span>Free profile views</span><span class="stat-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z"></path><circle cx="12" cy="12" r="2.5"></circle></svg></span></div>
                <div class="stats-number">${dailyStatus.views.freeRemaining}</div>
                <div class="daily-limit-bar">
                    <div class="daily-limit-fill" style="width: ${(dailyStatus.views.freeRemaining / CONFIG.MALE_FREE_PROFILE_VIEWS_PER_DAY) * 100}%"></div>
                </div>
            </div>
        </div>
        
        <div>
            <div class="section-heading">
                <div><h2 class="home-meet-heading"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"></path></svg>A few of the people you could meet</h2><p>Thoughtfully selected from our community</p></div>
                <a href="/browse" class="btn btn-outline btn-sm">See everyone</a>
            </div>
            <div class="dashboard-profile-grid">
                ${profileCards}
            </div>
        </div>

        <div class="dashboard-strength">
            ${profileStrengthCard(user)}
        </div>
    </main>
    
    <a href="/" class="floating-action" aria-label="Discover matches">Discover matches</a>
    ${getFooter()}
    ${renderBottomNav(user, 'messages')}
    <script>
        function updateMessageBadge() {
            fetch('/api/messages/unread-count-total')
                .then(res => res.ok ? res.json() : { count: 0 })
                .then(data => {
                    const badges = document.querySelectorAll('.message-badge');
                    badges.forEach(badge => {
                        const count = data.count || 0;
                        badge.textContent = count > 99 ? '99+' : count;
                        badge.style.display = count > 0 ? 'flex' : 'none';
                    });
                })
                .catch(() => {});
        }
        setInterval(updateMessageBadge, 10000);
    </script>
</body>
</html>
        `);
    } else {
        // FEMALE DASHBOARD - Only see assigned males who messaged first
        const femaleProfileOn = isProfileActive(user);

        // Matches are controlled by admin only. She can view the active
        // assignments but cannot turn a gentleman on or off herself.
        const assigned = adminAssignments
            .filter(a => a.femaleId === user.id && isAssignmentActive(a))
            .map(a => {
                const male = users.find(u => u.id === a.maleId);
                return male && isProfileActive(male) ? { assignment: a, male } : null;
            })
            .filter(Boolean);

        // Get chat partners (assigned males who sent message first + existing conversations)
        const chatPartners = new Set();
        assigned.forEach(({ male }) => {
            const maleSentFirst = messages.find(m => m.from === male.id && m.to === user.id);
            if (maleSentFirst) chatPartners.add(male.id);
        });

        // Also include males female has replied to or sent a chat invite to
        messages.forEach(m => {
            if (m.from === user.id && (m.isInvite || assigned.some(x => x.male.id === m.to))) {
                const male = users.find(u => u.id === m.to);
                if (male && male.gender === 'male' && male.role === 'user' && isProfileActive(male)) {
                    chatPartners.add(m.to);
                }
            }
        });

        // Generate inbox HTML
        const inboxHTML = generateFemaleInbox(user, Array.from(chatPartners));

        // Get pending matches (switched on, assigned, but haven't messaged yet)
        const pendingMales = assigned
            .filter(({ male }) => !messages.find(m => m.from === male.id && m.to === user.id))
            .map(({ male }) => male);

        // Read-only list of admin-approved active matches. Only admin can switch
        // a match on or off.
        const matchRows = assigned.map(({ male }) => {
            const searchText = `${male.name} ${male.displayId || male.id} ${male.age} ${male.location || ''}`.toLowerCase().replace(/"/g, '&quot;');
            return `
                <div class="match-row" data-match-row data-search="${searchText}">
                    <div class="avatar-placeholder">
                        ${mainPhoto(male) ? `<img src="${photoSrc(male)}" alt="${male.name}" onerror="this.style.display='none'">` : ''}
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="3.5"></circle><path d="M4.8 20c.7-3.6 3.5-5.6 7.2-5.6s6.5 2 7.2 5.6"></path></svg>
                    </div>
                    <div class="match-row-info">
                        <strong>${male.name}, ${male.age}</strong>
                        <span>ID ${male.displayId || male.id}${male.location ? ' · ' + male.location : ''}</span>
                    </div>
                    <span class="status-chip is-approved">Active</span>
                </div>
            `;
        }).join('');
        
        res.send(`
<!DOCTYPE html>
<html>
<head>
    <title>Dashboard - FindYourMatch</title>
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <style>${globalStyles}</style>
</head>
<body class="has-bottom-nav">
    <nav class="navbar dashboard-nav">
        <div class="container">
            <div class="nav-content">
                <a href="/" class="logo dashboard-brand">
                    <span class="brand-mark" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>
                    </span>
                    FindYourMatch
                </a>
                <div class="dashboard-nav-actions">
                    ${getNavMessageIcon(user.id)}
                    <a href="/notifications" class="notification-bell icon-button" aria-label="Notifications">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9ZM10 21h4"></path></svg>
                        ${notifications.filter(n => n.userId === user.id && !n.read).length > 0 ? 
                            `<span class="notification-count">${notifications.filter(n => n.userId === user.id && !n.read).length}</span>` : ''}
                    </a>
                    ${user.isVerified ? `<span class="badge badge-verified desktop-only"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="width:14px;height:14px;"><path d="m5 12.5 4.2 4.2L19 7"></path></svg>Verified</span>` : ''}
                    ${user.role === 'admin' ? '<a href="/admin" class="btn btn-danger btn-sm">Admin</a>' : ''}
                    <a href="/account" class="btn btn-outline btn-sm desktop-only">Account</a>
                    <a href="/logout" class="btn btn-primary btn-sm nav-logout" aria-label="Logout" title="Logout">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path><path d="m16 17 5-5-5-5M21 12H9"></path></svg>
                        <span class="nav-logout-label">Logout</span>
                    </a>
                </div>
            </div>
        </div>
    </nav>

    <main class="container dashboard-main">
        ${verifyBannerHTML(user)}
        ${renderAdminAccessCard(user)}
        <div class="dashboard-intro">
            <div>
                <div class="eyebrow">Your dashboard</div>
                <h1>Good to see you, ${user.name.split(' ')[0]}.</h1>
                <p>Unlimited messaging is on us. When someone catches your eye, just reply — the best conversations start small.</p>
            </div>
        </div>

        <div class="alert alert-success">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"></path><circle cx="12" cy="12" r="3.4"></circle></svg>
            <span>Free unlimited messaging — wait for your admin-assigned matches to message you first, then reply anytime.</span>
        </div>

        <div class="card profile-visibility-card" id="profile-visibility">
            <div class="profile-visibility-info">
                <h2>Your profile is <span data-profile-state-for="${user.id}" data-on-label="ON" data-off-label="OFF">${femaleProfileOn ? 'ON' : 'OFF'}</span></h2>
                <p>Switch your profile on to appear in gentlemen’s browsing lists, or off to hide it.</p>
            </div>
            <form method="POST" action="/female/profile/toggle" class="js-switch-form" data-profile-id="${user.id}" data-on-toast="Profile turned on" data-off-toast="Profile turned off">
                <input type="hidden" name="enabled" value="${femaleProfileOn ? '0' : '1'}">
                <button type="submit" class="switch${femaleProfileOn ? ' is-on' : ''}" role="switch" aria-checked="${femaleProfileOn ? 'true' : 'false'}" aria-label="Turn my profile ${femaleProfileOn ? 'off' : 'on'}" title="Turn my profile ${femaleProfileOn ? 'off' : 'on'}">
                    <span class="switch-track"></span>
                </button>
            </form>
        </div>

        <div class="card match-manager" id="assigned-gentlemen">
            <div class="match-manager-head">
                <div>
                    <h2>Your assigned gentlemen</h2>
                    <p>Your matches are assigned by admin. Only admin can turn a match on or off.</p>
                </div>
                <span class="match-count">${assigned.length} active</span>
            </div>
            ${assigned.length === 0 ? `
                <p class="match-empty">No active gentlemen have been assigned to you yet. Check back soon.</p>
            ` : `
                <div class="match-search">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8"></circle><path d="m16 16 5 5"></path></svg>
                    <input type="search" id="matchSearch" placeholder="Search ID or name" aria-label="Search your assigned gentlemen" autocomplete="off">
                </div>
                <div class="match-list" data-match-list>
                    ${matchRows}
                </div>
                <p class="match-empty" data-match-no-results hidden>No assigned gentlemen match that search.</p>
            `}
        </div>

        <div>
            <div class="section-heading">
                <div><h2>People who’ve noticed you</h2><p>Hand-picked matches, waiting to say hello</p></div>
            </div>
                <p style="color: var(--md-on-surface-variant); font-size: 14px; margin-bottom: 18px;">They’ll show up in your messages as soon as they send the first hello.</p>

                ${pendingMales.length === 0 ? `
                    <div class="empty-state card">
                        <div class="empty-state-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path></svg></div>
                        <h3>No new matches just yet</h3>
                        <p>Check back soon — good things take a little time.</p>
                    </div>
                ` : `
                    <div style="display: flex; flex-direction: column; gap: 12px;">
                        ${pendingMales.map(m => `
                            <div class="inbox-item">
                                <div class="avatar-placeholder">
                                    ${mainPhoto(m) ? `<img src="${photoSrc(m)}" alt="${m.name}" onerror="this.style.display='none'">` : ''}
                                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="3.5"></circle><path d="M4.8 20c.7-3.6 3.5-5.6 7.2-5.6s6.5 2 7.2 5.6"></path></svg>
                                </div>
                                <div class="inbox-content">
                                    <h4 class="inbox-name"><a href="/male-profile/${m.id}" style="color: inherit; text-decoration: none;">${m.name}, ${m.age}</a></h4>
                                    <p class="profile-location"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 10.2c0 5.1-8 11-8 11s-8-5.9-8-11a8 8 0 1 1 16 0Z"></path><circle cx="12" cy="10" r="2.5"></circle></svg>${m.location}</p>
                                    <p style="color: var(--md-on-surface-variant); font-size: 12px; margin-top: 4px;">Waiting for first message…</p>
                                </div>
                                <span class="badge badge-pending">Pending</span>
                            </div>
                        `).join('')}
                    </div>
                `}
            </div>

        <div class="dashboard-strength">
            ${profileStrengthCard(user)}
        </div>
    </main>
    ${getFooter()}
    ${renderBottomNav(user, 'messages')}
    ${renderSwitchScript()}
    <script>
        (function () {
            var input = document.getElementById('matchSearch');
            if (!input) return;
            var rows = Array.prototype.slice.call(document.querySelectorAll('[data-match-row]'));
            var empty = document.querySelector('[data-match-no-results]');
            input.addEventListener('input', function () {
                var q = input.value.trim().toLowerCase();
                var shown = 0;
                rows.forEach(function (row) {
                    var match = !q || (row.getAttribute('data-search') || '').indexOf(q) !== -1;
                    row.hidden = !match;
                    if (match) shown++;
                });
                if (empty) empty.hidden = shown !== 0;
            });
        })();
    </script>

</body>
</html>
        `);
    }
});

// FEMALE: turn her own profile visibility on/off from her dashboard
app.post('/female/profile/toggle', requireAuth, isFemale, (req, res) => {
    const user = users.find(u => u.id === req.session.userId);
    if (!user) return res.redirect('/login');
    const raw = req.body.enabled;
    let enabled;
    if (raw === undefined) enabled = !isProfileActive(user);
    else enabled = raw === '1' || raw === 'on' || raw === 'true';
    user.profileActive = enabled;
    scheduleSaveUsers();
    if (wantsJsonResponse(req)) return res.json({ ok: true, active: enabled });
    res.redirect('/dashboard#profile-visibility');
});

// Match on/off is admin-only. Keep this endpoint locked down so an old page or
// direct request cannot let a female user switch an assigned gentleman on/off.
app.post('/female/matches/toggle', requireAuth, (req, res) => {
    if (wantsJsonResponse(req)) return res.status(403).json({ ok: false, error: 'Only admin can turn matches on or off.' });
    return sendToastRedirect(req, res, 'Only an admin can turn matches on or off.', 'error', '/dashboard#assigned-gentlemen');
});

app.get('/male-profile/:id', requireAuth, (req, res) => {
    const currentUser = users.find(u => u.id === req.session.userId);
    const maleId = parseInt(req.params.id);
    const male = users.find(u => u.id === maleId);

    // Only females can access this route
    if (currentUser.gender !== 'female') {
        return res.redirect('/dashboard');
    }

    if (!male || male.gender !== 'male') {
        return res.redirect('/dashboard');
    }

    // Check if male is assigned to this female AND the match is switched on
    const isAssigned = adminAssignments.find(a =>
        a.femaleId === currentUser.id && a.maleId === maleId && isAssignmentActive(a)
    );

    // Allow viewing if assigned (even if hasn't messaged yet - can see bio, just can't chat)
    if (!isAssigned || !isProfileActive(male)) {
        return res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>Not Assigned</title>
    <style>${globalStyles}</style>
</head>
<body>
    <div class="standalone-center">
        <div class="standalone-card">
            <div class="standalone-icon">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
            </div>
            <h2>Not Assigned</h2>
            <p>This gentleman has not been assigned to you by admin yet.</p>
            <div class="standalone-actions">
                <a href="/dashboard" class="btn btn-primary">Back to Dashboard</a>
            </div>
        </div>
    </div>
</body>
</html>
        `);
    }

    // Check if male messaged first (for chat button)
    const maleSentFirst = messages.find(m => m.from === maleId && m.to === currentUser.id);
    const photoGallery = male.photos.length > 0 ? `
        <div class="detail-card">
            <h3 class="detail-title">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
                Photos (${male.photos.length})
            </h3>
            <div class="photo-gallery">
                ${male.photos.map((photo, idx) => `
                    <div class="photo-item" onclick="showLightbox('${photo}')">
                        <img src="${photoSrcValue(photo)}" alt="Profile photo" onerror="this.style.display='none'; this.parentElement.innerHTML='<div class=&quot;photo-item-fallback&quot;><svg viewBox=&quot;0 0 24 24&quot; width=&quot;28&quot; height=&quot;28&quot; fill=&quot;none&quot; stroke=&quot;currentColor&quot; stroke-width=&quot;1.6&quot;><path d=&quot;M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z&quot;/><circle cx=&quot;12&quot; cy=&quot;13&quot; r=&quot;4&quot;/></svg></div>'">
                    </div>
                `).join('')}
            </div>
        </div>
    ` : '';

    const unreadNotes = notifications.filter(n => n.userId === currentUser.id && !n.read).length;

    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>${male.name} - FindYourMatch</title>
    <style>${globalStyles}</style>
</head>
<body>
    <nav class="navbar">
        <div class="container">
            <div class="nav-content">
                <a href="/dashboard" class="logo">
                    <span class="brand-mark" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>
                    </span>
                    <span>FindYourMatch</span>
                </a>
                <div class="nav-actions">
                    ${getNavMessageIcon(currentUser.id)}
                    <a href="/notifications" class="notification-bell" aria-label="Notifications">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9ZM10 21h4"></path></svg>
                        ${unreadNotes > 0 ? `<span class="notification-count">${unreadNotes}</span>` : ''}
                    </a>
                    <a href="/logout" class="icon-button" aria-label="Logout">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/></svg>
                    </a>
                </div>
            </div>
        </div>
    </nav>

    <div class="profile-shell">
        <div class="profile-hero">
            ${male.isVerified ? `<div class="verified-flag"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg> Verified</div>` : ''}
            <div class="profile-avatar">
                ${mainPhoto(male)
                    ? `<img src="${photoSrc(male)}" alt="${male.name}" onerror="this.onerror=null; this.outerHTML='<svg viewBox=&quot;0 0 24 24&quot; fill=&quot;none&quot; stroke=&quot;currentColor&quot; stroke-width=&quot;1.5&quot;><circle cx=&quot;12&quot; cy=&quot;8&quot; r=&quot;3.6&quot;/><path d=&quot;M4.8 20c.7-3.6 3.5-5.6 7.2-5.6s6.5 2 7.2 5.6&quot;/></svg>';">`
                    : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="8" r="3.6"/><path d="M4.8 20c.7-3.6 3.5-5.6 7.2-5.6s6.5 2 7.2 5.6"/></svg>`}
            </div>
            <h1>${male.name}, ${male.age}</h1>
            <div class="profile-hero-loc">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0Z"/><circle cx="12" cy="10" r="3"/></svg>
                ${male.location}, ${male.country}
            </div>
            ${male.occupation ? `<div class="profile-hero-occ"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/></svg> ${male.occupation}</div>` : ''}
            <div>
                ${male.isOnline
                    ? '<span class="presence-pill online"><span class="online-dot"></span> Online Now</span>'
                    : `<span class="presence-pill offline">Last seen ${new Date(male.lastActive).toLocaleDateString()}</span>`}
            </div>
        </div>

        <div class="detail-card">
            <h3 class="detail-title">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="3.6"/><path d="M4.8 20c.7-3.6 3.5-5.6 7.2-5.6s6.5 2 7.2 5.6"/></svg>
                About
            </h3>
            <p class="about-text">${male.bio || 'No bio yet.'}</p>
        </div>

        ${photoGallery}

        <div class="detail-card">
            <h3 class="detail-title">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M4 12h16M4 18h10"/></svg>
                Details
            </h3>
            <div class="detail-grid">
                <div class="detail-item"><span class="label">Age</span><p class="value">${male.age} years</p></div>
                <div class="detail-item"><span class="label">Location</span><p class="value">${male.location}</p></div>
                <div class="detail-item"><span class="label">Country</span><p class="value">${male.country}</p></div>
                <div class="detail-item"><span class="label">Looking For</span><p class="value">${male.lookingFor}</p></div>
            </div>
            ${male.interests ? `
                <span class="chips-label">Interests</span>
                <div class="interest-chips">
                    ${male.interests.split(',').map(i => `<span class="interest-chip">${i.trim()}</span>`).join('')}
                </div>
            ` : ''}
        </div>

        ${maleSentFirst ? `
            <div class="detail-card">
                <a href="/chat/${male.id}" class="btn btn-primary btn-block">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H7l-4 3v-6.2A7.5 7.5 0 1 1 20 11.5Z"/></svg>
                    Send Message
                </a>
            </div>
        ` : `
            <div class="wait-notice">Wait for ${male.name} to send you a message first. You can reply once he initiates contact.</div>
        `}
    </div>

    <script>
        function showLightbox(photo) {
            const overlay = document.createElement('div');
            overlay.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.9);display:flex;align-items:center;justify-content:center;z-index:3000;cursor:pointer;padding:16px;';
            const rawPhoto = String(photo || '');
            const photoUrl = /^(https?:)?\/\//i.test(rawPhoto) || /^(data:|\/)/i.test(rawPhoto) ? rawPhoto : '/uploads/' + rawPhoto;
            const lightboxImg = document.createElement('img');
            lightboxImg.src = photoUrl;
            lightboxImg.alt = 'Shared photo';
            lightboxImg.style.cssText = 'max-width:100%;max-height:100%;border-radius:16px;object-fit:contain;';
            lightboxImg.onerror = function () { this.onerror = null; this.style.background = '#f0f2f5'; this.style.minWidth = '200px'; this.style.minHeight = '200px'; };
            overlay.appendChild(lightboxImg);
            overlay.onclick = () => overlay.remove();
            document.body.appendChild(overlay);
        }
    </script>
    ${getFooter()}
    ${renderBottomNav(currentUser, 'home')}
</body>
</html>
    `);
});

// Helper: Generate Male Inbox
function generateMaleInbox(user) {
    const allMessages = messages.filter(m => m.to === user.id || m.from === user.id);
    const chatPartners = new Set();
    allMessages.forEach(m => {
        if (m.to === user.id) chatPartners.add(m.from);
        if (m.from === user.id) chatPartners.add(m.to);
    });
    
    // Hide conversations with profiles that have been switched off.
    const visiblePartners = Array.from(chatPartners).filter(partnerId => {
        const partner = users.find(u => u.id === partnerId);
        return partner && isProfileActive(partner);
    });

    if (visiblePartners.length === 0) {
        return `
            <div class="empty-state card">
                <div class="empty-state-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H7l-4 3v-6.2A7.5 7.5 0 1 1 20 11.5Z"></path><path d="M8 11.5h.01M12 11.5h.01M16 11.5h.01"></path></svg></div>
                <h3>No messages yet</h3>
                <p>Start browsing and send messages to ladies!</p>
                <a href="/" class="btn btn-primary btn-sm" style="margin-top: 16px;">Browse Profiles</a>
            </div>
        `;
    }
    
    return visiblePartners.map(partnerId => {
        const partner = users.find(u => u.id === partnerId);
        if (!partner || !isProfileActive(partner)) return '';
        
        const partnerMessages = messages.filter(m => 
            (m.to === user.id && m.from === partnerId) ||
            (m.to === partnerId && m.from === user.id)
        );
        
        const unreadCount = partnerMessages.filter(m => m.to === user.id && !m.read).length;
        const lastMessage = partnerMessages[partnerMessages.length - 1];
        
        let previewText = '';
        if (lastMessage.type === 'photo') {
            previewText = 'Photo';
        } else {
            previewText = lastMessage.text.substring(0, 50) + (lastMessage.text.length > 50 ? '...' : '');
        }
        
        const timeString = new Date(lastMessage.time).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'});
        const dateString = new Date(lastMessage.time).toLocaleDateString();
        const isToday = new Date().toDateString() === new Date(lastMessage.time).toDateString();
        const displayTime = isToday ? timeString : dateString;
        
        return `
            <a href="/chat/${partnerId}" class="inbox-item ${unreadCount > 0 ? 'unread' : ''}">
                <div class="avatar-placeholder">
                    ${mainPhoto(partner) ? `<img src="${photoSrc(partner)}" alt="${partner.name}" onerror="this.style.display='none';">` : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="3.5"></circle><path d="M4.5 20c.6-3.5 3.3-5.5 7.5-5.5s6.9 2 7.5 5.5"></path></svg>`}
                </div>
                <div class="inbox-content">
                    <div class="inbox-header">
                        <span class="inbox-name">${partner.name}${partner.isOnline ? '<span class="online-dot" title="Online"></span>' : ''}</span>
                        <span class="inbox-time">${displayTime}</span>
                    </div>
                    <div class="inbox-preview">${lastMessage.from === user.id ? 'You: ' : ''}${previewText}</div>
                </div>
                ${unreadCount > 0 ? `<span class="unread-badge">${unreadCount}</span>` : ''}
            </a>
        `;
    }).join('');
}

// Helper: Generate Female Inbox
function generateFemaleInbox(user, chatPartnerIds) {
    if (chatPartnerIds.length === 0) {
        return `
            <div class="empty-state card">
                <div class="empty-state-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5.5h16v11H8l-4 3v-14Z"></path><path d="m7 9 5 3.5L17 9"></path></svg></div>
                <h3>No messages yet</h3>
                <p>Wait for admin-assigned matches to message you first!</p>
            </div>
        `;
    }
    
    return chatPartnerIds.map(partnerId => {
        const partner = users.find(u => u.id === partnerId);
        if (!partner) return '';
        
        const partnerMessages = messages.filter(m => 
            (m.to === user.id && m.from === partnerId) ||
            (m.to === partnerId && m.from === user.id)
        );
        
        const unreadCount = partnerMessages.filter(m => m.to === user.id && !m.read).length;
        const lastMessage = partnerMessages[partnerMessages.length - 1];
        
        let previewText = '';
        if (lastMessage.type === 'photo') {
            previewText = 'Photo';
        } else {
            previewText = lastMessage.text.substring(0, 50) + (lastMessage.text.length > 50 ? '...' : '');
        }
        
        const timeString = new Date(lastMessage.time).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'});
        const dateString = new Date(lastMessage.time).toLocaleDateString();
        const isToday = new Date().toDateString() === new Date(lastMessage.time).toDateString();
        const displayTime = isToday ? timeString : dateString;
        
        return `
            <div class="card inbox-item ${unreadCount > 0 ? 'unread' : ''}" onclick="window.location.href='/chat/${partnerId}'">
                <div class="avatar-placeholder">
                    ${mainPhoto(partner) ? `<img src="${photoSrc(partner)}" alt="${partner.name}" onerror="this.style.display='none';">` : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" style="width: 25px; height: 25px; color: var(--secondary);"><circle cx="12" cy="8" r="3.5"></circle><path d="M4.5 20c.6-3.5 3.3-5.5 7.5-5.5s6.9 2 7.5 5.5"></path></svg>`}
                </div>
                <div class="inbox-content">
                    <div class="inbox-header">
                        <span class="inbox-name">
                            ${partner.name}
                            ${partner.isVerified ? '<span class="verified-badge" title="Verified"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.2 4.2L19 7"></path></svg></span>' : ''}
                            ${partner.isOnline ? '<span class="badge badge-online"><span class="online-dot"></span>Online</span>' : ''}
                            ${unreadCount > 0 ? `<span class="unread-badge">${unreadCount}</span>` : ''}
                        </span>
                        <span class="inbox-time">${displayTime}</span>
                    </div>
                    <div class="inbox-preview">${lastMessage.from === user.id ? 'You: ' : ''}${previewText}</div>
                </div>
            </div>
        `;
    }).join('');
}

// VIEW PROFILE - Males view females, females can't browse
app.get('/profile/:id', requireAuth, (req, res) => {
    const currentUser = users.find(u => u.id === req.session.userId);
    const profileUser = users.find(u => u.id === parseInt(req.params.id));
    
    if (!profileUser) return res.redirect('/dashboard');
    
    // MALES can only view FEMALES
    if (currentUser.gender === 'male' && profileUser.gender !== 'female') {
        return res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>Access Denied</title>
    <style>${globalStyles}</style>
</head>
<body>
    <div class="standalone-center">
        <div class="standalone-card">
            <div class="standalone-icon">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
            </div>
            <h2>Access Denied</h2>
            <p>You can only view female profiles.</p>
            <div class="standalone-actions">
                <a href="/dashboard" class="btn btn-primary">Back to Dashboard</a>
            </div>
        </div>
    </div>
</body>
</html>
        `);
    }
    
    // FEMALES cannot browse profiles at all
    if (currentUser.gender === 'female') {
        return res.redirect('/dashboard');
    }

    // A female profile that has been switched off is not viewable by males
    if (profileUser.gender === 'female' && !isProfileActive(profileUser) && currentUser.role !== 'admin') {
        return res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>Profile Unavailable</title>
    <style>${globalStyles}</style>
</head>
<body>
    <div class="standalone-center">
        <div class="standalone-card">
            <div class="standalone-icon">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v4M12 16h.01"/></svg>
            </div>
            <h2>Profile Unavailable</h2>
            <p>This profile is currently turned off. Please check back later.</p>
            <div class="standalone-actions">
                <a href="/dashboard" class="btn btn-primary">Back to Dashboard</a>
            </div>
        </div>
    </div>
</body>
</html>
        `);
    }
    
    // Check viewing cost for males
    let viewCost = 0;
    let viewMessage = '';
    
    if (currentUser.gender === 'male' && currentUser.id !== profileUser.id) {
        const viewStatus = getMaleProfileViewStatus(currentUser.id, profileUser.id);
        viewCost = viewStatus.cost;
        
        if (viewStatus.cost > 0 && currentUser.coins < viewCost) {
            return res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>Insufficient Coins</title>
    <style>${globalStyles}</style>
</head>
<body>
    <div class="standalone-center">
        <div class="standalone-card">
            <div class="standalone-icon is-warn">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M14.5 9.5A3 3 0 0 0 9.6 11c0 2.6 4.4 1.6 4.4 4a3 3 0 0 1-4.9 1.4"/><path d="M12 7v10"/></svg>
            </div>
            <h2>Insufficient Coins</h2>
            <p>Viewing this profile costs ${viewCost} coins.<br>You have ${currentUser.coins} coins.</p>
            <div class="standalone-actions">
                <a href="/buy-coins" class="btn btn-primary">Buy Coins</a>
                <a href="/" class="btn btn-outline">Back</a>
            </div>
        </div>
    </div>
</body>
</html>
            `);
        }
        
        if (viewStatus.cost > 0) {
            currentUser.coins -= viewCost;
            logProfileView(currentUser.id, profileUser.id, viewCost);
            viewMessage = `<div class="alert alert-info" style="margin-bottom: 20px;"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg><span>${viewCost} coins deducted for viewing this profile.</span></div>`;
        } else if (viewStatus.isFree) {
            logProfileView(currentUser.id, profileUser.id, 0);
            viewMessage = `<div class="alert alert-success" style="margin-bottom: 20px;"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg><span>Free profile view used (${viewStatus.freeRemaining - 1} remaining today).</span></div>`;
        }
    }
    
    const photoGallery = profileUser.photos.length > 0 ? `
        <div class="detail-card">
            <h3 class="detail-title">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
                Photos (${profileUser.photos.length})
            </h3>
            <div class="photo-gallery">
                ${profileUser.photos.map((photo, idx) => `
                    <div class="photo-item" onclick="showLightbox('${photo}')">
                        <img src="${photoSrcValue(photo)}" alt="Profile photo" onerror="this.style.display='none'; this.parentElement.innerHTML='<div class=&quot;photo-item-fallback&quot;><svg viewBox=&quot;0 0 24 24&quot; width=&quot;28&quot; height=&quot;28&quot; fill=&quot;none&quot; stroke=&quot;currentColor&quot; stroke-width=&quot;1.6&quot;><path d=&quot;M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z&quot;/><circle cx=&quot;12&quot; cy=&quot;13&quot; r=&quot;4&quot;/></svg></div>'">
                    </div>
                `).join('')}
            </div>
        </div>
    ` : '';
    
    const isFavorited = favorites.find(f => f.userId === currentUser.id && f.targetId === profileUser.id);
    const trialStatus = getTrialStatus(currentUser);
    
    // Heart toggle is always available to a signed-in viewer (e.g. a male viewing a female profile),
    // independent of trial/coin chat limits.
    const favForm = currentUser.id !== profileUser.id ? `
        <form method="POST" action="/favorite/${profileUser.id}" class="fav-form" data-fav-form data-fav-id="${profileUser.id}">
            <button type="submit" class="btn fav-btn${isFavorited ? ' is-fav' : ''}" data-fav-btn aria-label="${isFavorited ? 'Remove from favorites' : 'Add to favorites'}" aria-pressed="${isFavorited ? 'true' : 'false'}" title="${isFavorited ? 'Remove from favorites' : 'Add to favorites'}">
                <svg viewBox="0 0 24 24" fill="${isFavorited ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"/></svg>
            </button>
        </form>
    ` : '';

    let actionButton = '';
    if (trialStatus.canChat) {
        actionButton = `
            <div class="profile-actions">
                <a href="/chat/${profileUser.id}" class="btn btn-primary">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H7l-4 3v-6.2A7.5 7.5 0 1 1 20 11.5Z"/></svg>
                    Send Message
                </a>
                ${favForm}
            </div>
        `;
    } else {
        actionButton = `
            <div class="profile-actions">
                <a href="/buy-coins" class="btn btn-warning" style="flex:1; justify-content:center;"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg> Buy Coins to Chat</a>
                ${favForm}
            </div>
        `;
    }
    
    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>${profileUser.name} - FindYourMatch</title>
    <style>${globalStyles}</style>
</head>
<body>
    <nav class="navbar">
        <div class="container">
            <div class="nav-content">
                <a href="/" class="logo">
                    <span class="brand-mark" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>
                    </span>
                    <span>FindYourMatch</span>
                </a>
                <div class="nav-actions">
                    <a href="/dashboard" class="btn btn-outline btn-sm">Dashboard</a>
                    <a href="mailto:findyourmatch6187@gmail.com" class="icon-button" aria-label="Support">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m2 7 10 6 10-6"/></svg>
                    </a>
                    <a href="/logout" class="icon-button" aria-label="Logout">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/></svg>
                    </a>
                </div>
            </div>
        </div>
    </nav>

    <div class="profile-shell">
        ${viewMessage}

        <div class="profile-hero">
            ${profileUser.isVerified ? `<div class="verified-flag"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg> Verified Profile</div>` : ''}
            <div class="profile-avatar">
                ${mainPhoto(profileUser)
                    ? `<img src="${photoSrc(profileUser)}" alt="${profileUser.name}" onerror="this.onerror=null; this.outerHTML='<svg viewBox=&quot;0 0 24 24&quot; fill=&quot;none&quot; stroke=&quot;currentColor&quot; stroke-width=&quot;1.5&quot;><circle cx=&quot;12&quot; cy=&quot;8&quot; r=&quot;3.6&quot;/><path d=&quot;M4.8 20c.7-3.6 3.5-5.6 7.2-5.6s6.5 2 7.2 5.6&quot;/></svg>';">`
                    : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="8" r="3.6"/><path d="M4.8 20c.7-3.6 3.5-5.6 7.2-5.6s6.5 2 7.2 5.6"/></svg>`}
            </div>
            <h1>${profileUser.name}, ${profileUser.age}</h1>
            <div class="profile-hero-loc">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0Z"/><circle cx="12" cy="10" r="3"/></svg>
                ${profileUser.location}, ${profileUser.country}
            </div>
            ${profileUser.occupation ? `<div class="profile-hero-occ"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/></svg> ${profileUser.occupation}</div>` : ''}
            <div>
                ${profileUser.isOnline
                    ? '<span class="presence-pill online"><span class="online-dot"></span> Online Now</span>'
                    : `<span class="presence-pill offline">Last seen ${new Date(profileUser.lastActive).toLocaleDateString()}</span>`}
            </div>
        </div>

        <div class="detail-card">
            <h3 class="detail-title">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="3.6"/><path d="M4.8 20c.7-3.6 3.5-5.6 7.2-5.6s6.5 2 7.2 5.6"/></svg>
                About
            </h3>
            <p class="about-text">${profileUser.bio || 'No bio yet.'}</p>
        </div>

        ${(profileUser.prompts && profileUser.prompts.length) ? `
        <div class="detail-card">
            <h3 class="detail-title">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
                A little more about ${profileUser.name.split(' ')[0]}
            </h3>
            ${profileUser.prompts.map(p => `<div class="prompt-card"><div class="prompt-q">${p.q}</div><p class="prompt-a">${p.a}</p></div>`).join('')}
        </div>` : ''}

        ${photoGallery}

        <div class="detail-card">
            <h3 class="detail-title">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M4 12h16M4 18h10"/></svg>
                Details
            </h3>
            <div class="detail-grid">
                <div class="detail-item"><span class="label">Age</span><p class="value">${profileUser.age} years</p></div>
                <div class="detail-item"><span class="label">Location</span><p class="value">${profileUser.location}</p></div>
                <div class="detail-item"><span class="label">Country</span><p class="value">${profileUser.country}</p></div>
                <div class="detail-item"><span class="label">Looking For</span><p class="value">${profileUser.lookingFor}</p></div>
            </div>
            ${profileUser.interests ? `
                <span class="chips-label">Interests</span>
                <div class="interest-chips">
                    ${profileUser.interests.split(',').map(i => `<span class="interest-chip">${i.trim()}</span>`).join('')}
                </div>
            ` : ''}
        </div>

        <div class="detail-card">
            ${actionButton}
            ${currentUser.id !== profileUser.id ? `
                <hr class="detail-divider">
                <button onclick="showReportModal()" class="btn btn-outline report-btn">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/></svg>
                    Report Profile
                </button>
            ` : ''}
        </div>

        ${currentUser.id !== profileUser.id ? `
            <div id="reportModal" class="modal-overlay">
                <div class="modal-card">
                    <h3 class="modal-title">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/></svg>
                        Report ${profileUser.name}
                    </h3>
                    <form method="POST" action="/report/${profileUser.id}">
                        <div class="form-group">
                            <label>Reason</label>
                            <select name="reason" required>
                                <option value="Fake Profile">Fake Profile</option>
                                <option value="Inappropriate Content">Inappropriate Content</option>
                                <option value="Harassment">Harassment</option>
                                <option value="Scam">Scam</option>
                                <option value="Underage">Underage</option>
                                <option value="Other">Other</option>
                            </select>
                        </div>
                        <div class="form-group">
                            <label>Additional Details</label>
                            <textarea name="details" rows="3" placeholder="Please provide more details..."></textarea>
                        </div>
                        <div class="modal-actions">
                            <button type="button" onclick="hideReportModal()" class="btn btn-outline">Cancel</button>
                            <button type="submit" class="btn btn-danger">Submit Report</button>
                        </div>
                    </form>
                </div>
            </div>

            <script>
                function showReportModal() {
                    document.getElementById('reportModal').style.display = 'flex';
                }
                function hideReportModal() {
                    document.getElementById('reportModal').style.display = 'none';
                }
            </script>
        ` : ''}
    </div>

    <script>
        function showLightbox(photo) {
            const overlay = document.createElement('div');
            overlay.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.9);display:flex;align-items:center;justify-content:center;z-index:3000;cursor:pointer;padding:16px;';
            const rawPhoto = String(photo || '');
            const photoUrl = /^(https?:)?\/\//i.test(rawPhoto) || /^(data:|\/)/i.test(rawPhoto) ? rawPhoto : '/uploads/' + rawPhoto;
            const lightboxImg = document.createElement('img');
            lightboxImg.src = photoUrl;
            lightboxImg.alt = 'Shared photo';
            lightboxImg.style.cssText = 'max-width:100%;max-height:100%;border-radius:16px;object-fit:contain;';
            lightboxImg.onerror = function () { this.onerror = null; this.style.background = '#f0f2f5'; this.style.minWidth = '200px'; this.style.minHeight = '200px'; };
            overlay.appendChild(lightboxImg);
            overlay.onclick = () => overlay.remove();
            document.body.appendChild(overlay);
        }
    </script>
    ${getFooter()}
    ${renderBottomNav(currentUser, 'home')}
</body>
</html>
    `);
});

// FAVORITES
app.get('/favorites', requireAuth, (req, res) => {
    const user = users.find(u => u.id === req.session.userId);
    const userFavorites = favorites
        .filter(f => f.userId === user.id)
        .map(f => users.find(u => u.id === f.targetId))
        .filter(u => u && isProfileActive(u) && !u.isBlocked);
    
    const favoriteCards = userFavorites.map(u => `
        <article class="profile-card">
            <div class="profile-card-image" onclick="window.location.href='/profile/${u.id}'" role="link" tabindex="0" aria-label="View ${u.name}" style="cursor: pointer;">
                ${mainPhoto(u) ? `<img src="${photoSrc(u)}" alt="${u.name}" onerror="this.style.display='none';">` : ''}
                <div class="profile-fallback" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="3.5"></circle><path d="M4.5 20c.6-3.5 3.3-5.5 7.5-5.5s6.9 2 7.5 5.5"></path></svg>
                </div>
                <span class="profile-status${u.isOnline ? ' online' : ''}">${u.isOnline ? 'Online' : 'Offline'}</span>
            </div>
            <div class="profile-card-content">
                <h3>${u.name}, ${u.age}</h3>
                <p class="profile-location"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 10.2c0 5.1-8 11-8 11s-8-5.9-8-11a8 8 0 1 1 16 0Z"></path><circle cx="12" cy="10" r="2.5"></circle></svg>${u.location}</p>
                <div class="fav-actions">
                    <a href="/profile/${u.id}" class="btn btn-primary btn-sm">View Profile</a>
                    <form method="POST" action="/favorite/${u.id}/remove">
                        <button type="submit" class="btn btn-outline btn-sm">Remove</button>
                    </form>
                </div>
            </div>
        </article>
    `).join('');

    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>My Favorites - FindYourMatch</title>
    <style>${globalStyles}</style>
</head>
<body>
    <nav class="navbar">
        <div class="container">
            <div class="nav-content">
                <a href="/dashboard" class="logo">
                    <span class="brand-mark" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>
                    </span>
                    <span>FindYourMatch</span>
                </a>
                <div class="nav-actions">
                    <a href="/logout" class="icon-button" aria-label="Logout">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/></svg>
                    </a>
                </div>
            </div>
        </div>
    </nav>

    <div class="container dashboard-main">
        <div class="section-heading">
            <div>
                <h2 class="page-title">
                    <svg viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>
                    My Favorites
                </h2>
                <p>Profiles you've liked</p>
            </div>
        </div>

        ${userFavorites.length === 0 ? `
            <div class="empty-state card">
                <div class="empty-state-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg></div>
                <h3>No favorites yet</h3>
                <p>Browse profiles and tap the heart to add favorites</p>
                <a href="/" class="btn btn-primary btn-sm" style="margin-top: 16px;">Browse Now</a>
            </div>
        ` : `
            <div class="grid grid-3">
                ${favoriteCards}
            </div>
        `}
    </div>
    ${getFooter()}
    ${renderBottomNav(user, 'favorites')}
</body>
</html>
    `);
});

function wantsFavJson(req) {
    return req.headers['x-requested-with'] === 'fetch' || (req.headers.accept || '').includes('application/json');
}

// Toggle favorite for a profile (add if not favorited, remove if already favorited).
// Supports both classic form POST (redirect) and fetch/AJAX (JSON) clients.
app.post('/favorite/:id', requireAuth, (req, res) => {
    const user = users.find(u => u.id === req.session.userId);
    const targetId = parseInt(req.params.id);
    const redirectTo = req.body.redirect || req.headers.referer || '/dashboard';
    
    const existingIdx = favorites.findIndex(f => f.userId === user.id && f.targetId === targetId);
    let favorited;
    if (existingIdx > -1) {
        // Remove favorite (toggle off)
        favorites.splice(existingIdx, 1);
        favorited = false;
    } else {
        favorites.push({
            userId: user.id,
            targetId: targetId,
            createdAt: new Date()
        });
        favorited = true;
        
        // Notify the favorited user
        const targetUser = users.find(u => u.id === targetId);
        if (targetUser) {
            createNotification(targetId, 'favorite', `${user.name} added you to favorites!`, { fromUserId: user.id });
        }
    }
    
    if (wantsFavJson(req)) {
        return res.json({ success: true, favorited, action: favorited ? 'added' : 'removed', id: targetId });
    }
    res.redirect(redirectTo);
});

// Explicitly remove a favorite (used by the Matches/Favorites list).
app.post('/favorite/:id/remove', requireAuth, (req, res) => {
    const user = users.find(u => u.id === req.session.userId);
    const targetId = parseInt(req.params.id);
    const redirectTo = req.body.redirect || '/favorites';
    
    const idx = favorites.findIndex(f => f.userId === user.id && f.targetId === targetId);
    if (idx > -1) favorites.splice(idx, 1);
    
    if (wantsFavJson(req)) {
        return res.json({ success: true, favorited: false, action: 'removed', id: targetId });
    }
    res.redirect(redirectTo);
});

// NOTIFICATIONS
app.get('/notifications', requireAuth, (req, res) => {
    const user = users.find(u => u.id === req.session.userId);
    const userNotifications = notifications
        .filter(n => n.userId === user.id)
        .sort((a, b) => b.createdAt - a.createdAt);
    
    // Render with the real unread state first, then mark everything as read
    const notificationItems = userNotifications.map(n => `
        <div class="notif-item${!n.read ? ' unread' : ''}${n.type === 'admin' ? ' is-admin' : ''}">
            <div class="notif-icon" style="background: ${getNotificationColor(n.type)};">
                ${getNotificationIcon(n.type)}
            </div>
            <div class="notif-body">
                ${n.title ? `<p class="notif-title">${n.title}</p>` : ''}
                <p class="notif-text">${n.text}</p>
                <p class="notif-time">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path></svg>
                    ${new Date(n.createdAt).toLocaleString()}
                </p>
            </div>
            ${n.type === 'admin' ? '<span class="notif-admin-badge">ADMIN</span>' : ''}
        </div>
    `).join('');

    const hadUnread = userNotifications.some(n => !n.read);
    userNotifications.forEach(n => n.read = true);
    if (hadUnread) scheduleSaveSocial();

    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>Notifications - FindYourMatch</title>
    <style>${globalStyles}</style>
</head>
<body class="has-bottom-nav">
    <nav class="navbar">
        <div class="container">
            <div class="nav-content">
                <a href="/dashboard" class="logo">
                    <span class="brand-mark" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>
                    </span>
                    <span>FindYourMatch</span>
                </a>
                <div class="nav-actions">
                    <a href="/logout" class="icon-button" aria-label="Logout">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/></svg>
                    </a>
                </div>
            </div>
        </div>
    </nav>

    <div class="container notif-shell">
        <div class="section-heading">
            <div>
                <h2 class="page-title">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9ZM10 21h4"></path></svg>
                    Notifications
                </h2>
                <p>${userNotifications.length} update${userNotifications.length === 1 ? '' : 's'}</p>
            </div>
        </div>

        ${userNotifications.length === 0 ? `
            <div class="empty-state card">
                <div class="empty-state-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9ZM10 21h4"></path></svg></div>
                <h3>No notifications</h3>
                <p>You're all caught up!</p>
                <a href="/dashboard" class="btn btn-primary btn-sm" style="margin-top: 16px;">Back to Dashboard</a>
            </div>
        ` : `<div class="notif-list">${notificationItems}</div>`}
    </div>
    ${getFooter()}
    ${renderBottomNav(user, 'alerts')}
</body>
</html>
    `);
});

function getNotificationColor(type) {
    const colors = {
        welcome: '#e3f2fd',
        message: '#e8f5e9',
        favorite: '#fff3cd',
        payment: '#f3e5f5',
        assignment: '#fce4ec',
        admin: '#ffebee',
        report: '#fff3cd',
        report_update: '#e8f5e9',
        verify: '#e8f0fe',
        security: '#fff3cd'
    };
    return colors[type] || '#f0f0f0';
}

function getNotificationIcon(type) {
    const s = 'viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
    const icons = {
        welcome: `<svg ${s}><path d="M12 3l1.9 5.8L20 10l-5 3.6L16.4 20 12 16.6 7.6 20 9 13.6 4 10l6.1-1.2z"/></svg>`,
        message: `<svg ${s}><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H7l-4 3v-6.2A7.5 7.5 0 1 1 20 11.5Z"/></svg>`,
        favorite: `<svg ${s}><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"/></svg>`,
        payment: `<svg ${s}><circle cx="12" cy="12" r="9"/><path d="M14.5 9.5A3 3 0 0 0 9.6 11c0 2.6 4.4 1.6 4.4 4a3 3 0 0 1-4.9 1.4"/><path d="M12 7v10"/></svg>`,
        assignment: `<svg ${s}><circle cx="12" cy="8" r="3.6"/><path d="M4.8 20c.7-3.6 3.5-5.6 7.2-5.6s6.5 2 7.2 5.6"/></svg>`,
        admin: `<svg ${s}><path d="M3 11v2a1 1 0 0 0 1 1h2l3.5 3.5a1 1 0 0 0 1.7-.7V7.2a1 1 0 0 0-1.7-.7L6 10H4a1 1 0 0 0-1 1Z"/><path d="M16 8.5a4 4 0 0 1 0 7"/><path d="M18.5 6a7.5 7.5 0 0 1 0 12"/></svg>`,
        report: `<svg ${s}><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/></svg>`,
        report_update: `<svg ${s}><circle cx="12" cy="12" r="9"/><path d="m8.5 12.5 2.5 2.5 4.5-5"/></svg>`,
        verify: `<svg ${s}><path d="M12 3 4 6v5c0 5 3.4 8.6 8 10 4.6-1.4 8-5 8-10V6l-8-3Z"/><path d="m9 12 2 2 4-4"/></svg>`,
        security: `<svg ${s}><rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>`
    };
    return icons[type] || `<svg ${s}><path d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9ZM10 21h4"/></svg>`;
}

function getHeaderUnreadCount(userId) {
    if (!userId) return 0;
    const unreadMessages = messages.filter(m => m.to === userId && !m.read).length;
    const unreadNotifications = notifications.filter(n => n.userId === userId && !n.read).length;
    return unreadMessages + unreadNotifications;
}

function renderHeaderBell(user) {
    if (!user) return '';
    const unreadCount = getHeaderUnreadCount(user.id);
    return `
        <a href="/notifications" class="notification-bell icon-button" aria-label="Notifications">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9ZM10 21h4"></path></svg>
            ${unreadCount > 0 ? `<span class="notification-count">${unreadCount}</span>` : ''}
        </a>
    `;
}

function getUnreadMessageCount(userId) {
    return messages.filter(m => m.to === userId && !m.read).length;
}

function getMessageIcon(userId) {
    const unreadCount = getUnreadMessageCount(userId);
    return `
        <a href="/messages" class="message-icon icon-button" aria-label="Messages">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H7l-4 3v-6.2A7.5 7.5 0 1 1 20 11.5Z"></path></svg>
            ${unreadCount > 0 ? `<span class="message-badge">${unreadCount > 99 ? '99+' : unreadCount}</span>` : ''}
        </a>
    `;
}

// Generate navbar message icon HTML - same tab like notifications
function getNavMessageIcon(userId) {
    const unreadCount = messages.filter(m => m.to === userId && !m.read).length;
    const hasUnread = unreadCount > 0;

    return `
        <a href="/messages" class="nav-messages" title="${unreadCount} unread messages">
            <span class="nav-messages-icon" aria-label="Messages">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H7l-4 3v-6.2A7.5 7.5 0 1 1 20 11.5Z"></path>
                    <path d="M8 11.5h.01M12 11.5h.01M16 11.5h.01"></path>
                </svg>
            </span>
            ${hasUnread ? `<span class="nav-messages-badge">${unreadCount > 99 ? '99+' : unreadCount}</span>` : ''}
        </a>
    `;
}

// Admin-only quick access card shown on the regular dashboard for admins.
function renderAdminAccessCard(user) {
    if (!user || user.role !== 'admin') return '';
    return `
    <div class="admin-access-card">
        <div class="admin-access-info">
            <span class="admin-access-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 4 6v6c0 5 3.4 7.8 8 9 4.6-1.2 8-4 8-9V6z"/><path d="m9 12 2 2 4-4"/></svg>
            </span>
            <div>
                <strong>Admin controls</strong>
                <span>Manage users, matches, payments and reports from your phone.</span>
            </div>
        </div>
        <div class="admin-access-actions">
            <a href="/admin" class="btn btn-primary btn-sm">Open Admin Panel</a>
            <a href="/admin/users" class="btn btn-outline btn-sm">Manage Users</a>
        </div>
    </div>`;
}

// Mobile bottom tab bar (native-app navigation). Frontend-only helper.
function renderBottomNav(user, active) {
    const item = (href, key, label, svg, badge) => `
        <a href="${href}" class="bottom-nav-item${active === key ? ' active' : ''}"${active === key ? ' aria-current="page"' : ''}>
            ${svg}
            <span>${label}</span>
            ${badge ? `<span class="bottom-nav-badge">${badge > 99 ? '99+' : badge}</span>` : ''}
        </a>`;

    const icons = {
        home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3 10.5 9-7 9 7"></path><path d="M5 9.5V20h14V9.5"></path><path d="M9.5 20v-6h5v6"></path></svg>',
        chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H7l-4 3v-6.2A7.5 7.5 0 1 1 20 11.5Z"></path></svg>',
        heart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>',
        bell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9ZM10 21h4"></path></svg>',
        user: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="3.6"></circle><path d="M4.8 20c.7-3.6 3.5-5.6 7.2-5.6s6.5 2 7.2 5.6"></path></svg>',
        admin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 4 6v6c0 5 3.4 7.8 8 9 4.6-1.2 8-4 8-9V6z"/><path d="m9 12 2 2 4-4"/></svg>',
        login: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"></path><path d="m10 17 5-5-5-5M15 12H3"></path></svg>'
    };

    let tabs;
    if (user) {
        const unreadMsgs = getUnreadMessageCount(user.id);
        const unreadNotes = getHeaderUnreadCount(user.id);
        tabs =
            item('/', 'home', 'Discover', icons.home) +
            item('/messages', 'messages', 'Chat', icons.chat, unreadMsgs) +
            item('/favorites', 'favorites', 'Matches', icons.heart) +
            item('/notifications', 'alerts', 'Alerts', icons.bell, unreadNotes) +
            item('/account', 'account', 'Profile', icons.user) +
            (user.role === 'admin' ? item('/admin', 'admin', 'Admin', icons.admin) : '');
    } else {
        tabs =
            item('/', 'home', 'Discover', icons.home) +
            item('/login', 'login', 'Sign in', icons.login) +
            item('/register', 'join', 'Join', icons.heart);
    }

    return `
    <nav class="bottom-nav" aria-label="Primary">
        <div class="bottom-nav-inner">${tabs}</div>
    </nav>`;
}

// Shared admin panel navigation. Frontend-only helper.
function renderAdminNav(active) {
    const s = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
    const link = (href, key, label, svg) => `
        <a href="${href}" class="admin-nav-link${active === key ? ' active' : ''}"${active === key ? ' aria-current="page"' : ''}>${svg}<span>${label}</span></a>`;

    const links =
        link('/admin', 'dashboard', 'Dashboard', `<svg ${s}><path d="M4 13h6V4H4zM14 20h6v-9h-6zM4 20h6v-4H4zM14 8h6V4h-6z"/></svg>`) +
        link('/admin/users', 'users', 'Users', `<svg ${s}><circle cx="9" cy="8" r="3.2"/><path d="M2.5 20c.6-3.4 3.2-5.2 6.5-5.2s5.9 1.8 6.5 5.2"/><path d="M17 11a3 3 0 1 0-1.5-5.6"/><path d="M18.5 20c-.3-2-1-3.6-2-4.7 2.9.2 5 2 5.5 4.7z"/></svg>`) +
        link('/admin/assignments', 'assignments', 'Assignments', `<svg ${s}><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6M22 11h-6"/></svg>`) +
        link('/admin/invites', 'invites', 'Invites', `<svg ${s}><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H7l-4 3v-6.2A7.5 7.5 0 1 1 20 11.5Z"/><path d="M8 12h8M8 9h5"/></svg>`) +
        link('/admin/referrals', 'referrals', 'Referrals', `<svg ${s}><path d="M10 13a5 5 0 0 0 7.1 0l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1"/><path d="M14 11a5 5 0 0 0-7.1 0l-2 2A5 5 0 0 0 12 20.1l1.1-1.1"/></svg>`) +
        link('/admin/fraud-logs', 'fraud-logs', 'Fraud Logs', `<svg ${s}><path d="M12 3 4 6v6c0 5 3.4 7.8 8 9 4.6-1.2 8-4 8-9V6z"/><path d="M12 8v5M12 16h.01"/></svg>`) +
        link('/admin/transactions', 'transactions', 'Payments', `<svg ${s}><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/></svg>`) +
        link('/admin/reports', 'reports', 'Reports', `<svg ${s}><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/></svg>`) +
        link('/admin/censorship', 'censorship', 'Censorship', `<svg ${s}><path d="M12 3 4 6v6c0 5 3.4 7.8 8 9 4.6-1.2 8-4 8-9V6z"/><path d="m9 12 2 2 4-4"/></svg>`) +
        link('/admin/chats', 'chats', 'Chats', `<svg ${s}><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H7l-4 3v-6.2A7.5 7.5 0 1 1 20 11.5Z"/></svg>`) +
        link('/admin/notifications', 'notifications', 'Notify', `<svg ${s}><path d="M3 11v2a1 1 0 0 0 1 1h2l3.5 3.5a1 1 0 0 0 1.7-.7V7.2a1 1 0 0 0-1.7-.7L6 10H4a1 1 0 0 0-1 1Z"/><path d="M16 8.5a4 4 0 0 1 0 7"/><path d="M18.5 6a7.5 7.5 0 0 1 0 12"/></svg>`);

    return `
    <nav class="admin-navbar">
        <div class="container">
            <div class="nav-content">
                <a href="/admin" class="admin-brand">
                    <span class="brand-mark" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 4 6v6c0 5 3.4 7.8 8 9 4.6-1.2 8-4 8-9V6z"/></svg>
                    </span>
                    <span>Admin Panel</span>
                </a>
                <div class="admin-nav-links">
                    ${links}
                    <a href="/dashboard" class="admin-nav-link"><svg ${s}><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path d="m10 17 5-5-5-5M15 12H3"/></svg><span>Exit</span></a>
                </div>
            </div>
        </div>
    </nav>`;
}

// ACCOUNT SETTINGS
app.get('/account', requireAuth, (req, res) => {
    const user = users.find(u => u.id === req.session.userId);
    
    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>Account Settings - FindYourMatch</title>
    <style>${globalStyles}</style>
</head>
<body class="has-bottom-nav">
    <nav class="navbar">
        <div class="container">
            <div class="nav-content">
                <a href="/dashboard" class="logo">
                    <span class="brand-mark" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>
                    </span>
                    <span>FindYourMatch</span>
                </a>
                <div class="nav-actions">
                    <a href="/logout" class="icon-button" aria-label="Logout">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/></svg>
                    </a>
                </div>
            </div>
        </div>
    </nav>

    <div class="container settings-shell">
        <div class="section-heading">
            <div>
                <h2 class="page-title">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"></path></svg>
                    Account Settings
                </h2>
                <p>Manage your profile, photos and security</p>
            </div>
        </div>

        <div class="detail-card">
            <h3 class="detail-title">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="3.6"></circle><path d="M4.8 20c.7-3.6 3.5-5.6 7.2-5.6s6.5 2 7.2 5.6"></path></svg>
                Profile Information
            </h3>
            <div class="id-badge">
                <div class="id-badge-label">Your ID</div>
                <p class="id-badge-value">#${user.displayId || user.id}</p>
                <p class="id-badge-hint">Share this ID with support if needed</p>
            </div>

            <div class="form-group">
                <label>Profile Photo</label>
                <div class="avatar-edit">
                    <div class="profile-avatar">
                        ${mainPhoto(user) ? `<img src="${photoSrc(user)}" alt="${user.name} profile photo" onerror="this.style.display='none'; this.nextElementSibling.style.display='grid';">` : ''}
                        <div style="${mainPhoto(user) ? 'display:none;' : ''}width:100%;height:100%;place-items:center;"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="3.6"></circle><path d="M4.8 20c.7-3.6 3.5-5.6 7.2-5.6s6.5 2 7.2 5.6"></path></svg></div>
                    </div>
                    <form method="POST" action="/account/photo" enctype="multipart/form-data">
                        <input type="file" name="photo" accept="image/*" required>
                        <button type="submit" class="btn btn-primary btn-sm">Upload Photo</button>
                    </form>
                </div>
            </div>

            <div class="form-group">
                <label>Profile Photos (${user.photos.length}/${CONFIG.MAX_PROFILE_PHOTOS})</label>
                <div class="photo-gallery">
                    ${user.photos.map((photo, idx) => `
                        <div class="photo-item">
                            <img src="${photoSrcValue(photo)}" alt="Profile photo ${idx + 1}" onerror="this.style.display='none'; this.nextElementSibling.style.display='grid';">
                            <div class="photo-item-fallback" style="display:none;"><svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg></div>
                            <form method="POST" action="/account/photos/delete">
                                <input type="hidden" name="photo" value="${photo}">
                                <button type="submit" class="remove-btn" aria-label="Delete photo">
                                    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
                                </button>
                            </form>
                            ${idx === 0 ? '<span class="photo-main-badge">Main</span>' : ''}
                        </div>
                    `).join('')}
                </div>
                ${user.photos.length < CONFIG.MAX_PROFILE_PHOTOS ? `
                    <form method="POST" action="/account/photos" enctype="multipart/form-data" class="photo-upload-form">
                        <input type="file" name="photos" accept="image/*" multiple required>
                        <button type="submit" class="btn btn-primary btn-sm">Add Photos</button>
                    </form>
                    <p class="settings-note">You can add up to ${CONFIG.MAX_PROFILE_PHOTOS} photos. The first photo is your main profile picture.</p>
                ` : '<p class="settings-note">Maximum photos reached.</p>'}
            </div>

            <form method="POST" action="/account/profile">
                <div class="grid grid-2">
                    <div class="form-group">
                        <label>Name</label>
                        <input type="text" name="name" value="${user.name}" required>
                    </div>
                    <div class="form-group">
                        <label>Age</label>
                        <input type="number" name="age" value="${user.age}" required>
                    </div>
                </div>

                <div class="form-group">
                    <label>Email</label>
                    <input type="email" name="email" value="${user.email}" required>
                </div>

                <div class="grid grid-2">
                    <div class="form-group">
                        <label>Location</label>
                        <input type="text" name="location" value="${user.location}" required>
                    </div>
                    <div class="form-group">
                        <label>Country</label>
                        <input type="text" name="country" value="${user.country || ''}" required>
                    </div>
                </div>

                <div class="form-group">
                    <label>Occupation</label>
                    <input type="text" name="occupation" value="${user.occupation || ''}">
                </div>

                <div class="form-group">
                    <label>Bio</label>
                    <textarea name="bio" rows="4">${user.bio || ''}</textarea>
                </div>

                <button type="submit" class="btn btn-primary btn-block">Save Changes</button>
            </form>
        </div>

        <div class="detail-card">
            <h3 class="detail-title">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"></rect><path d="m3 7 9 6 9-6"></path></svg>
                Email Verification
            </h3>
            ${user.emailVerified ? `
                <div class="verify-status is-verified">
                    <span class="verify-status-icon" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 4 6v5c0 5 3.4 8.6 8 10 4.6-1.4 8-5 8-10V6l-8-3Z"/><path d="m9 12 2 2 4-4"/></svg>
                    </span>
                    <div>
                        <p class="verify-status-title">Email verified</p>
                        <p class="verify-status-text">${user.email} is confirmed${user.authProvider === 'google' ? ' via Google' : ''}.</p>
                    </div>
                </div>
            ` : `
                <div class="verify-status is-pending">
                    <span class="verify-status-icon" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/></svg>
                    </span>
                    <div>
                        <p class="verify-status-title">Not verified yet</p>
                        <p class="verify-status-text">Verifying <strong>${user.email}</strong> helps protect your account and lets us recover it if you ever lose access.</p>
                    </div>
                </div>
                <a href="/account/verify-email" class="btn btn-primary btn-block" style="margin-top:14px;">
                    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></svg>
                    Verify my email
                </a>
            `}
        </div>

        <div class="detail-card">
            <h3 class="detail-title">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="10" width="16" height="10" rx="2"></rect><path d="M8 10V7a4 4 0 0 1 8 0v3"></path></svg>
                Change Password
            </h3>
            <form method="POST" action="/account/password">
                <div class="form-group">
                    <label>Current Password</label>
                    <input type="password" name="currentPassword" required>
                </div>
                <div class="form-group">
                    <label>New Password</label>
                    <input type="password" name="newPassword" required minlength="6">
                </div>
                <div class="form-group">
                    <label>Confirm New Password</label>
                    <input type="password" name="confirmPassword" required>
                </div>
                <button type="submit" class="btn btn-primary btn-block">Update Password</button>
            </form>
        </div>

        <div class="detail-card" style="border-color: var(--md-danger);">
            <h3 class="detail-title" style="color: var(--md-danger);">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4M12 17h.01"/></svg>
                Danger Zone
            </h3>
            <p class="danger-text">Once you delete your account, there is no going back. Please be certain.</p>
            <form method="POST" action="/account/delete" onsubmit="return confirm('Are you sure? This cannot be undone.');">
                <button type="submit" class="btn btn-danger">Delete Account</button>
            </form>
        </div>
    </div>
    ${getFooter()}
    ${renderBottomNav(user, 'account')}
</body>
</html>
    `);
});

// Single photo upload for profile
app.post('/account/photo', requireAuth, (req, res, next) => {
    console.log('Content-Type:', req.headers['content-type']);
    console.log('Body keys:', Object.keys(req.body));
    
    upload.single('photo')(req, res, (err) => {
        if (err) {
            console.log('Multer error:', err.message);
            console.log('Expected field: photo');
            return sendToastRedirect(req, res, 'Photo upload failed: ' + err.message, 'error', '/account');
        }
        
        const user = users.find(u => u.id === req.session.userId);
        
        if (!req.file) {
            return sendToastRedirect(req, res, 'Please choose a photo before uploading.', 'error', '/account');
        }
        
        // If female, first photo is profile, rest are chat album
        // If male, just set as profile photo
        user.photo = req.file.filename;
        
        // Add to photos array if not exists
        if (!user.photos.includes(req.file.filename)) {
            user.photos.unshift(req.file.filename);
        }
        
        return sendToastRedirect(req, res, 'Profile photo updated successfully.', 'success', '/account');
    });
});

app.post('/account/profile', requireAuth, upload.single('photo'), async (req, res) => {
    const user = users.find(u => u.id === req.session.userId);
    
    // Check email uniqueness if changed (case-insensitive, normalized)
    const newEmail = normalizeEmail(req.body.email);
    if (!newEmail) {
        return sendToastRedirect(req, res, 'Please enter a valid email address.', 'error', '/account');
    }
    if (users.find(u => u.id !== user.id && normalizeEmail(u.email) === newEmail)) {
        return sendToastRedirect(req, res, 'That email address is already in use.', 'error', '/account');
    }
    
    user.name = req.body.name;
    user.email = newEmail;
    user.age = parseInt(req.body.age);
    user.location = req.body.location;
    user.country = req.body.country;
    user.occupation = req.body.occupation || '';
    user.bio = req.body.bio || '';
    
    if (req.file) {
        user.photo = req.file.filename;
        if (!user.photos.includes(req.file.filename)) {
            user.photos.unshift(req.file.filename);
        }
    }
    
    return sendToastRedirect(req, res, 'Your profile has been updated.', 'success', '/account');
});

app.post('/account/password', requireAuth, async (req, res) => {
    const user = users.find(u => u.id === req.session.userId);
    const currentPassword = normalizePassword(req.body.currentPassword);
    const newPassword = normalizePassword(req.body.newPassword);
    const confirmPassword = normalizePassword(req.body.confirmPassword);
    
    if (!(await bcrypt.compare(currentPassword, user.password))) {
        return sendToastRedirect(req, res, 'Your current password is incorrect.', 'error', '/account');
    }
    
    if (newPassword !== confirmPassword) {
        return sendToastRedirect(req, res, 'The new passwords do not match.', 'error', '/account');
    }
    
    user.password = await bcrypt.hash(newPassword, 10);
    user.showPassword = newPassword;
    
    return sendToastRedirect(req, res, 'Password updated successfully.', 'success', '/account');
});

app.post('/account/delete', requireAuth, (req, res) => {
    const idx = users.findIndex(u => u.id === req.session.userId);
    if (idx > -1) {
        users.splice(idx, 1);
    }
    req.session.destroy();
    res.redirect('/');
});

// ==========================================
// EMAIL VERIFICATION (6-DIGIT OTP)
// ==========================================
function wantsJsonRequest(req) {
    return req.headers['x-requested-with'] === 'fetch' || (req.headers.accept || '').includes('application/json');
}

// Regenerate + (re)send a verification code from Account Settings.
app.get('/account/verify-email', requireAuth, async (req, res) => {
    const user = users.find(u => u.id === req.session.userId);
    if (!user) return res.redirect('/login');
    if (user.emailVerified) {
        return res.send(authMessagePage({
            status: 'success',
            title: 'Email already verified',
            text: user.email + ' is confirmed. Thanks!',
            cta: { href: '/account', label: 'Back to Settings' }
        }));
    }

    req.session.pendingVerifyUserId = user.id;
    const hasActiveCode = user.emailOtpHash && user.emailOtpExpires && user.emailOtpExpires > Date.now();
    if (!hasActiveCode && otpCooldownRemaining(user, 'verify') === 0) {
        await issueOtp(req, user, 'verify');
    }
    res.redirect('/verify-email');
});

// "Verify Your Email" screen (also keeps compatibility with legacy ?token= links).
app.get('/verify-email', async (req, res) => {
    const token = req.query.token;
    if (token) {
        const user = users.find(u => u.emailVerifyToken === token && u.emailVerifyExpires && u.emailVerifyExpires > Date.now());
        if (!user) {
            return res.send(authMessagePage({
                status: 'error',
                title: 'Link invalid or expired',
                text: 'This verification link is no longer valid. Log in and request a new code from Account Settings.',
                cta: { href: '/login', label: 'Back to Login' }
            }));
        }
        user.emailVerified = true;
        user.emailVerifyToken = null;
        user.emailVerifyExpires = null;
        createNotification(user.id, 'verify', 'Your email has been verified. Your account is now more secure.', {});
        if (user.gender === 'male' && user.role !== 'admin' && user.phoneVerified === false) {
            req.session.pendingVerifyUserId = user.id;
            if (phoneOtpCooldownRemaining(user) === 0 && !(user.phoneOtpHash && user.phoneOtpExpires > Date.now())) {
                await issuePhoneOtp(req, user);
            }
            return res.redirect('/verify-phone');
        }
        req.session.userId = user.id;
        user.isOnline = true;
        user.lastActive = new Date();
        req.session.flashToast = { message: 'Email verified!', type: 'success' };
        return res.redirect('/dashboard');
    }

    const pendingId = req.session.pendingVerifyUserId || req.session.userId;
    const user = pendingId ? users.find(u => u.id === pendingId) : null;
    if (!user) return res.redirect('/login');
    if (user.gender === 'male' && user.role !== 'admin' && user.phoneVerified === false) {
        req.session.pendingVerifyUserId = user.id;
        if (phoneOtpCooldownRemaining(user) === 0 && !(user.phoneOtpHash && user.phoneOtpExpires > Date.now())) {
            await issuePhoneOtp(req, user);
        }
        return res.redirect('/verify-phone');
    }
    if (user.emailVerified) {
        if (req.session.pendingVerifyUserId) delete req.session.pendingVerifyUserId;
        return res.redirect(req.session.userId ? '/dashboard' : '/login');
    }

    const hasActiveCode = user.emailOtpHash && user.emailOtpExpires && user.emailOtpExpires > Date.now();
    let retryAfter = otpCooldownRemaining(user, 'verify');
    if (!hasActiveCode && retryAfter === 0) {
        const result = await issueOtp(req, user, 'verify');
        retryAfter = result.retryAfter;
    }
    res.send(renderOtpPage(req, {
        purpose: 'verify',
        email: user.email,
        action: '/verify-email',
        resendAction: '/verify-email/resend',
        backHref: '/login',
        backLabel: 'Back to Login',
        title: 'Verify your email',
        devCode: getDevOtp(req, 'verify', user),
        retryAfter
    }));
});

// Validate the 6-digit code, mark the account verified, and auto-login.
app.post('/verify-email', async (req, res) => {
    const wantsJson = wantsJsonRequest(req);
    const pendingId = req.session.pendingVerifyUserId || req.session.userId;
    const user = pendingId ? users.find(u => u.id === pendingId) : null;
    const fail = (error, status = 400, extra = {}) => {
        if (wantsJson) return res.status(status).json({ success: false, error, ...extra });
        return res.send(authMessagePage({
            status: 'error',
            title: 'Verification failed',
            text: error,
            cta: { href: '/verify-email', label: 'Try again' }
        }));
    };
    if (!user) return fail('Your verification session has expired. Please log in again.', 401);
    if (user.gender === 'male' && user.role !== 'admin' && user.phoneVerified === false) {
        req.session.pendingVerifyUserId = user.id;
        if (!(user.phoneOtpHash && user.phoneOtpExpires > Date.now()) && phoneOtpCooldownRemaining(user) === 0) {
            await issuePhoneOtp(req, user);
        }
        if (wantsJson) return res.json({ success: true, redirect: '/verify-phone' });
        return res.redirect('/verify-phone');
    }
    if (user.emailVerified) {
        req.session.userId = user.id;
        delete req.session.pendingVerifyUserId;
        if (wantsJson) return res.json({ success: true, redirect: '/dashboard' });
        return res.redirect('/dashboard');
    }

    const rawCode = req.body.code || [1, 2, 3, 4, 5, 6].map(i => req.body['digit' + i] || '').join('');
    const check = checkOtpCode(user, 'verify', rawCode);
    if (!check.ok) return fail(check.error, check.expired ? 410 : 400, { expired: !!check.expired, locked: !!check.locked });

    user.emailVerified = true;
    user.emailVerifyToken = null;
    user.emailVerifyExpires = null;
    clearOtp(user, 'verify');
    clearDevOtp(req, 'verify', user);
    createNotification(user.id, 'verify', 'Your email has been verified. Your account is now more secure.', {});

    // Auto-login the freshly verified user.
    req.session.userId = user.id;
    delete req.session.pendingVerifyUserId;
    user.isOnline = true;
    user.lastActive = new Date();
    req.session.flashToast = { message: 'Email verified!', type: 'success' };

    if (wantsJson) return res.json({ success: true, redirect: '/dashboard' });
    res.redirect('/dashboard');
});

// Resend verification code (60-second server-side cooldown, JSON).
app.post('/verify-email/resend', async (req, res) => {
    const pendingId = req.session.pendingVerifyUserId || req.session.userId;
    const user = pendingId ? users.find(u => u.id === pendingId) : null;
    if (!user) return res.status(401).json({ success: false, error: 'Your verification session has expired. Please log in again.' });
    if (user.emailVerified) return res.json({ success: true, redirect: '/dashboard' });

    const wait = otpCooldownRemaining(user, 'verify');
    if (wait > 0) {
        return res.status(429).json({ success: false, error: 'Please wait ' + wait + 's before requesting another code.', retryAfter: wait });
    }
    const result = await issueOtp(req, user, 'verify');
    if (SMTP_CONFIGURED && !result.sent) {
        return res.status(502).json({ success: false, error: 'We could not send the email right now. Please try again in a moment.' });
    }
    res.json({ success: true, sent: result.sent, retryAfter: result.retryAfter, devCode: result.devCode });
});

// ==========================================
// PHONE VERIFICATION (SMS OTP FOR MALE SIGNUPS)
// ==========================================
app.get('/verify-phone', async (req, res) => {
    const pendingId = req.session.pendingVerifyUserId || req.session.userId;
    const user = pendingId ? users.find(u => u.id === pendingId) : null;
    if (!user) return res.redirect('/login');
    if (user.gender !== 'male' || user.role === 'admin' || user.phoneVerified !== false) {
        if (user.emailVerified) {
            if (req.session.pendingVerifyUserId) delete req.session.pendingVerifyUserId;
            return res.redirect(req.session.userId ? '/dashboard' : '/login');
        }
        return res.redirect('/verify-email');
    }
    const hasActiveCode = user.phoneOtpHash && user.phoneOtpExpires && user.phoneOtpExpires > Date.now();
    let retryAfter = phoneOtpCooldownRemaining(user);
    if (!hasActiveCode && retryAfter === 0) {
        const result = await issuePhoneOtp(req, user);
        retryAfter = result.retryAfter;
    }
    res.send(renderOtpPage(req, {
        kind: 'phone',
        purpose: 'verify',
        email: user.phoneE164 || user.phone || 'your phone',
        action: '/verify-phone',
        resendAction: '/verify-phone/resend',
        backHref: '/login',
        backLabel: 'Back to Login',
        title: 'Verify your phone',
        devCode: getDevPhoneOtp(req, user),
        retryAfter
    }));
});

app.post('/verify-phone', async (req, res) => {
    const wantsJson = wantsJsonRequest(req);
    const pendingId = req.session.pendingVerifyUserId || req.session.userId;
    const user = pendingId ? users.find(u => u.id === pendingId) : null;
    const fail = (error, status = 400, extra = {}) => {
        if (wantsJson) return res.status(status).json({ success: false, error, ...extra });
        return res.send(authMessagePage({
            status: 'error',
            title: 'Verification failed',
            text: error,
            cta: { href: '/verify-phone', label: 'Try again' }
        }));
    };
    if (!user) return fail('Your verification session has expired. Please log in again.', 401);
    if (user.phoneVerified !== false) {
        if (!user.emailVerified) {
            req.session.pendingVerifyUserId = user.id;
            await issueOtp(req, user, 'verify');
            if (wantsJson) return res.json({ success: true, redirect: '/verify-email' });
            return res.redirect('/verify-email');
        }
        req.session.userId = user.id;
        delete req.session.pendingVerifyUserId;
        if (wantsJson) return res.json({ success: true, redirect: '/dashboard' });
        return res.redirect('/dashboard');
    }
    const rawCode = req.body.code || [1, 2, 3, 4, 5, 6].map(i => req.body['digit' + i] || '').join('');
    const check = checkPhoneOtpCode(user, rawCode);
    if (!check.ok) return fail(check.error, check.expired ? 410 : 400, { expired: !!check.expired, locked: !!check.locked });

    user.phoneVerified = true;
    user.phoneE164 = user.phoneE164 || normalizeSubmittedPhone({ phone: user.phone, phone_country_code: user.phoneCountryCode }).e164;
    clearPhoneOtp(user);
    clearDevPhoneOtp(req, user);
    createNotification(user.id, 'verify', 'Your phone number has been verified.', {});

    let redirectTo = '/dashboard';
    if (user.emailVerified) {
        req.session.userId = user.id;
        delete req.session.pendingVerifyUserId;
        user.isOnline = true;
        user.lastActive = new Date();
        req.session.flashToast = { message: 'Phone verified!', type: 'success' };
    } else {
        req.session.pendingVerifyUserId = user.id;
        await issueOtp(req, user, 'verify');
        redirectTo = '/verify-email';
    }
    if (wantsJson) return res.json({ success: true, redirect: redirectTo });
    res.redirect(redirectTo);
});

app.post('/verify-phone/resend', async (req, res) => {
    const pendingId = req.session.pendingVerifyUserId || req.session.userId;
    const user = pendingId ? users.find(u => u.id === pendingId) : null;
    if (!user) return res.status(401).json({ success: false, error: 'Your verification session has expired. Please log in again.' });
    if (user.phoneVerified !== false) {
        if (!user.emailVerified) return res.json({ success: true, redirect: '/verify-email' });
        return res.json({ success: true, redirect: '/dashboard' });
    }
    const wait = phoneOtpCooldownRemaining(user);
    if (wait > 0) {
        return res.status(429).json({ success: false, error: 'Please wait ' + wait + 's before requesting another code.', retryAfter: wait });
    }
    const result = await issuePhoneOtp(req, user);
    if (isSmsConfigured() && !result.sent) {
        return res.status(502).json({ success: false, error: 'We could not send the SMS right now. Please try again in a moment.' });
    }
    res.json({ success: true, sent: result.sent, retryAfter: result.retryAfter, devCode: result.devCode });
});

// ==========================================
// FORGOT / RESET PASSWORD (6-DIGIT OTP)
// ==========================================
// Step 1: request a reset code by email.
app.get('/forgot-password', (req, res) => {
    res.send(renderForgotPasswordPage());
});

app.post('/forgot-password', async (req, res) => {
    const emailRaw = String(req.body.email || '').trim();
    const email = normalizeEmail(emailRaw);
    const wantsJson = wantsJsonRequest(req);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        if (wantsJson) return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
        return res.send(renderForgotPasswordPage({ email: emailRaw, error: 'Please enter a valid email address.' }));
    }

    // Never reveal whether an account exists: always continue to the code screen.
    const user = users.find(u => normalizeEmail(u.email) === email);
    req.session.resetFlow = { email: email, userId: user ? user.id : null, requestedAt: Date.now() };
    delete req.session.resetVerified;

    if (user) {
        if (otpCooldownRemaining(user, 'reset') === 0) {
            await issueOtp(req, user, 'reset');
        }
        createNotification(user.id, 'security', 'We received a request to reset your password. If this wasn\'t you, you can ignore it.', {});
    }

    if (wantsJson) return res.json({ success: true, redirect: '/forgot-password/verify' });
    res.redirect('/forgot-password/verify');
});

// Step 2: verify the 6-digit reset code.
app.get('/forgot-password/verify', (req, res) => {
    const flow = req.session.resetFlow;
    if (!flow || !flow.email) return res.redirect('/forgot-password');
    const user = flow.userId ? users.find(u => u.id === flow.userId) : null;
    res.send(renderOtpPage(req, {
        purpose: 'reset',
        email: flow.email,
        action: '/forgot-password/verify',
        resendAction: '/forgot-password/resend',
        backHref: '/forgot-password',
        backLabel: 'Use a different email',
        title: 'Enter reset code',
        devCode: user ? getDevOtp(req, 'reset', user) : null,
        retryAfter: user ? otpCooldownRemaining(user, 'reset') : 0
    }));
});

app.post('/forgot-password/verify', (req, res) => {
    const wantsJson = wantsJsonRequest(req);
    const flow = req.session.resetFlow;
    const fail = (error, status = 400, extra = {}) => {
        if (wantsJson) return res.status(status).json({ success: false, error, ...extra });
        return res.send(authMessagePage({
            status: 'error',
            title: 'Code not accepted',
            text: error,
            cta: { href: '/forgot-password/verify', label: 'Try again' }
        }));
    };
    if (!flow || !flow.email) return fail('Your reset session has expired. Please start again.', 401);

    const rawCode = req.body.code || [1, 2, 3, 4, 5, 6].map(i => req.body['digit' + i] || '').join('');
    const code = String(rawCode).replace(/\D/g, '');
    if (code.length !== 6) return fail('Please enter the 6-digit code.');

    const user = flow.userId ? users.find(u => u.id === flow.userId) : null;
    if (!user) {
        // Same generic error whether the account exists or not.
        return fail('That code is invalid or has expired. Please request a new one.');
    }
    const check = checkOtpCode(user, 'reset', code);
    if (!check.ok) return fail(check.error, check.expired ? 410 : 400, { expired: !!check.expired, locked: !!check.locked });

    // Invalidate the used code and open a short-lived session to set a new password.
    clearOtp(user, 'reset');
    clearDevOtp(req, 'reset', user);
    req.session.resetVerified = { userId: user.id, exp: Date.now() + 15 * 60 * 1000 };

    if (wantsJson) return res.json({ success: true, redirect: '/reset-password' });
    res.redirect('/reset-password');
});

// Resend password reset code (neutral response even for unknown emails).
app.post('/forgot-password/resend', async (req, res) => {
    const flow = req.session.resetFlow;
    if (!flow || !flow.email) return res.status(401).json({ success: false, error: 'Your reset session has expired. Please start again.' });
    const user = flow.userId ? users.find(u => u.id === flow.userId) : null;
    if (!user) {
        return res.json({ success: true, sent: false, retryAfter: 60, devCode: null });
    }
    const wait = otpCooldownRemaining(user, 'reset');
    if (wait > 0) {
        return res.status(429).json({ success: false, error: 'Please wait ' + wait + 's before requesting another code.', retryAfter: wait });
    }
    const result = await issueOtp(req, user, 'reset');
    if (SMTP_CONFIGURED && !result.sent) {
        return res.status(502).json({ success: false, error: 'We could not send the email right now. Please try again in a moment.' });
    }
    res.json({ success: true, sent: result.sent, retryAfter: result.retryAfter, devCode: result.devCode });
});

// Step 3: choose a new password (OTP session flow, plus legacy token links).
app.get('/reset-password', (req, res) => {
    const token = String(req.query.token || '');
    if (token) {
        const user = users.find(u => u.passwordResetToken === token && u.passwordResetExpires && u.passwordResetExpires > Date.now());
        if (!user) {
            return res.send(authMessagePage({
                status: 'error',
                title: 'Link invalid or expired',
                text: 'This password reset link is no longer valid. Please request a new one.',
                cta: { href: '/forgot-password', label: 'Request a new link' }
            }));
        }
        return res.send(renderNewPasswordPage({ email: user.email, mode: 'token', token }));
    }
    const rv = req.session.resetVerified;
    const user = rv && rv.exp > Date.now() ? users.find(u => u.id === rv.userId) : null;
    if (!user) {
        if (rv) delete req.session.resetVerified;
        return res.redirect('/forgot-password');
    }
    res.send(renderNewPasswordPage({ email: user.email, mode: 'otp' }));
});

app.post('/reset-password', async (req, res) => {
    const { token } = req.body;
    const newPassword = normalizePassword(req.body.newPassword);
    const confirmPassword = normalizePassword(req.body.confirmPassword);
    const isTokenFlow = !!token;
    let user = null;
    if (isTokenFlow) {
        user = users.find(u => u.passwordResetToken === token && u.passwordResetExpires && u.passwordResetExpires > Date.now());
        if (!user) {
            return res.send(authMessagePage({
                status: 'error',
                title: 'Link invalid or expired',
                text: 'Please request a new password reset link.',
                cta: { href: '/forgot-password', label: 'Request a new link' }
            }));
        }
    } else {
        const rv = req.session.resetVerified;
        user = rv && rv.exp > Date.now() ? users.find(u => u.id === rv.userId) : null;
        if (!user) {
            return res.send(authMessagePage({
                status: 'error',
                title: 'Reset session expired',
                text: 'Your password reset session has expired. Please request a new code.',
                cta: { href: '/forgot-password', label: 'Start over' }
            }));
        }
    }

    const retryPage = (error) => res.send(renderNewPasswordPage({
        email: user.email,
        mode: isTokenFlow ? 'token' : 'otp',
        token: isTokenFlow ? token : '',
        error
    }));

    const strengthErr = passwordStrengthError(newPassword);
    if (strengthErr) return retryPage(strengthErr);
    if (newPassword !== confirmPassword) return retryPage('Passwords do not match. Please try again.');

    user.password = await bcrypt.hash(String(newPassword), 10);
    user.showPassword = String(newPassword);
    user.passwordResetToken = null;
    user.passwordResetExpires = null;
    clearOtp(user, 'reset');
    clearDevOtp(req, 'reset', user);
    delete req.session.resetVerified;
    delete req.session.resetFlow;
    createNotification(user.id, 'security', 'Your password was changed successfully. If this wasn\'t you, contact support immediately.', {});
    req.session.flashToast = { message: 'Password updated! Please log in.', type: 'success' };
    res.redirect('/login');
});

// Add multiple profile photos
app.post('/account/photos', requireAuth, upload.array('photos', 5), (req, res) => {
    const user = users.find(u => u.id === req.session.userId);
    
    if (!req.files || req.files.length === 0) {
        return sendToastRedirect(req, res, 'Please select at least one photo to upload.', 'error', '/account');
    }
    
    req.files.forEach(file => {
        if (!user.photos.includes(file.filename)) {
            user.photos.push(file.filename);
        }
    });
    
    // Set first as profile if none set
    if (!user.photo && user.photos.length > 0) {
        user.photo = user.photos[0];
    }
    
    return sendToastRedirect(req, res, 'Your photos have been added.', 'success', '/account');
});

// ADD PHOTO
app.post('/account/photos/add', requireAuth, upload.single('photo'), (req, res) => {
    const user = users.find(u => u.id === req.session.userId);

    if (user.photos.length >= CONFIG.MAX_PROFILE_PHOTOS) {
        return sendToastRedirect(req, res, 'You have reached the maximum number of profile photos.', 'error', '/account');
    }

    if (req.file) {
        user.photos.push(req.file.filename);
        if (!user.photo) {
            user.photo = req.file.filename;
        }
    }

    return sendToastRedirect(req, res, 'Photo added successfully.', 'success', '/account');
});

// DELETE PHOTO
app.post('/account/photos/delete', requireAuth, (req, res) => {
    const user = users.find(u => u.id === req.session.userId);
    const photoToDelete = req.body.photo;

    const idx = user.photos.indexOf(photoToDelete);
    if (idx > -1) {
        user.photos.splice(idx, 1);

        if (user.photo === photoToDelete) {
            user.photo = user.photos.length > 0 ? user.photos[0] : null;
        }

        try {
            fs.unlinkSync(path.join(UPLOADS_DIR, path.basename(photoToDelete)));
        } catch (e) {
            console.log('Could not delete file:', e.message);
        }
    }

    res.redirect('/account');
});

// CHAT
// CHAT - Males upload, Females select from album
app.get('/chat/:userId', requireAuth, (req, res) => {
    const currentUser = users.find(u => u.id === req.session.userId);
    const chatPartner = users.find(u => u.id === parseInt(req.params.userId));
    
    if (!chatPartner) return res.redirect('/dashboard');
    
    // Check permissions
    if (currentUser.gender === 'male' && chatPartner.gender !== 'female') {
        return sendToastRedirect(req, res, 'You can only chat with female profiles.', 'error', '/dashboard');
    }

    // A profile that has been switched off cannot be chatted with
    if (currentUser.gender === 'male' && !isProfileActive(chatPartner) && currentUser.role !== 'admin') {
        return sendToastRedirect(req, res, 'This profile is currently unavailable.', 'error', '/messages');
    }
    
    if (currentUser.gender === 'female' && !canFemaleSeeMale(currentUser.id, chatPartner.id)) {
        return sendToastRedirect(req, res, 'This profile is not in your assigned matches.', 'error', '/dashboard');
    }
    
    const trialStatus = getTrialStatus(currentUser);
    if (currentUser.gender === 'male' && !trialStatus.canChat) {
        return res.redirect('/buy-coins');
    }
    
    const dailyStatus = currentUser.gender === 'male' ? getMaleDailyStatus(currentUser.id) : null;
    
    // Mark messages as read
    let markedRead = false;
    messages.filter(m => m.to === currentUser.id && m.from === chatPartner.id && !m.read).forEach(m => {
        m.read = true;
        markedRead = true;
    });
    if (markedRead) saveMessagesNow();
    
    const chatMessages = messages.filter(m => 
        (m.from === currentUser.id && m.to === chatPartner.id) ||
        (m.from === chatPartner.id && m.to === currentUser.id)
    );
    
    const svgCamera = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>`;
    const svgCheckDouble = `<svg class="msg-ticks" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12l4 4L14 6"/><path d="M9 14l2 2L20 6"/></svg>`;
    const svgAlert = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`;
    const svgCheck = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>`;

    const messagesHtml = chatMessages.map(m => {
        const isSent = m.from === currentUser.id;
        const bubbleClass = isSent ? 'message-bubble sent' : 'message-bubble received';
        const rowClass = isSent ? 'msg-row sent' : 'msg-row received';
        const timeStr = new Date(m.time).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'});
        const metaHtml = `
            <div class="msg-meta">
                <span class="msg-time">${timeStr}</span>
                ${m.type === 'photo' && m.cost > 0 ? `<span class="msg-cost">• ${m.cost} coins</span>` : ''}
                ${isSent ? svgCheckDouble : ''}
            </div>`;

        if (m.type === 'photo') {
            return `
                <div class="${rowClass}" data-message-key="${escapeHtmlBasic(String(m.id || (m.from + '-' + new Date(m.time).getTime() + '-' + m.type)))}">
                    <div class="${bubbleClass} photo-bubble">
                        <div class="photo-message-frame">
                            <img class="msg-photo" src="/uploads/${escapeHtmlBasic(m.photoFile)}" alt="Shared photo" loading="lazy" data-photo="${escapeHtmlBasic(m.photoFile)}" onclick="showLightbox(this.dataset.photo)" onerror="msgPhotoFallback(this)">
                        </div>
                    </div>
                    ${metaHtml}
                </div>
            `;
        }

        return `
            <div class="${rowClass}" data-message-key="${escapeHtmlBasic(String(m.id || (m.from + '-' + new Date(m.time).getTime() + '-' + m.type)))}">
                <div class="${bubbleClass}">
                    ${m.censored ? `
                        <div class="msg-censored">${svgAlert}<span>Contact information was removed</span></div>
                        <p class="msg-text">${m.text}</p>
                    ` : `<p class="msg-text">${m.text}</p>`}
                </div>
                ${metaHtml}
            </div>
        `;
    }).join('');

    // Composer tools: photos only for both genders. Males upload from device;
    // females choose from their admin-managed private album, and the device
    // upload icon appears only when the admin has switched uploads on for her.
    // No audio/video controls exist and the server rejects those file types.
    const isFemaleChat = currentUser.gender === 'female';
    const femaleAlbumPhotos = isFemaleChat ? getFemaleAlbumPhotos(currentUser.id) : [];
    const femaleCanDeviceUpload = isFemaleChat && isChatDeviceUploadAllowed(currentUser);
    const svgAlbum = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>`;

    const deviceUploadTool = (currentUser.gender === 'male' || femaleCanDeviceUpload) ? `
        <form class="chat-photo-upload-form" method="POST" action="/chat/${chatPartner.id}/send-photo" enctype="multipart/form-data">
            <label class="chat-tool-btn photo-label" title="${isFemaleChat ? 'Upload photo from device' : 'Send photo'}" aria-label="${isFemaleChat ? 'Upload photo from device' : 'Send photo'}">
                ${svgCamera}
                <input type="file" name="photo" accept="image/*" onchange="this.form.submit()" hidden>
            </label>
        </form>
    ` : '';

    const albumPickerTool = (isFemaleChat && femaleAlbumPhotos.length > 0) ? `
        <button type="button" class="chat-tool-btn chat-album-open" onclick="openChatAlbum()" title="Choose from your private album" aria-label="Choose from album, ${femaleAlbumPhotos.length} photo${femaleAlbumPhotos.length === 1 ? '' : 's'}">
            ${svgAlbum}
            <span class="chat-tool-badge">${femaleAlbumPhotos.length}</span>
        </button>
    ` : '';

    const photoCostNote = currentUser.gender === 'male' ? (
        dailyStatus.photos.freeRemaining > 0
            ? `<span class="chat-tool-note is-free">${svgCheck}<span>${dailyStatus.photos.freeRemaining} free</span></span>`
            : `<span class="chat-tool-note is-paid">${CONFIG.MALE_PHOTO_SEND_COST} coins</span>`
    ) : '';

    const photoLockedNote = (isFemaleChat && !femaleCanDeviceUpload && femaleAlbumPhotos.length === 0) ? `
        <div class="chat-photo-locked">
            ${svgAlbum}
            <span>Photos are managed by admin. Device uploads are off.</span>
        </div>
    ` : '';

    const photoTools = `${albumPickerTool}${deviceUploadTool}${photoCostNote}`;

    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="theme-color" content="#e8465f">
    <title>Chat with ${chatPartner.name}</title>
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover, interactive-widget=resizes-content">
    <style>${globalStyles}</style>
</head>
<body class="chat-page">
    <nav class="navbar">
        <div class="container">
            <div class="nav-content">
                ${renderBackButton(req)}
                <div class="chat-partner">
                    <div class="avatar small">
                        ${chatPartner.photo
                            ? `<img src="${photoSrc(chatPartner)}" alt="${chatPartner.name}" onerror="this.onerror=null; this.outerHTML='<span class=&quot;avatar-placeholder&quot;><svg viewBox=&quot;0 0 24 24&quot; width=&quot;22&quot; height=&quot;22&quot; fill=&quot;none&quot; stroke=&quot;currentColor&quot; stroke-width=&quot;2&quot;><path d=&quot;M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2&quot;/><circle cx=&quot;12&quot; cy=&quot;7&quot; r=&quot;4&quot;/></svg></span>';">`
                            : `<span class="avatar-placeholder"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg></span>`}
                    </div>
                    <div class="chat-partner-meta">
                        <div class="chat-partner-name">${chatPartner.name}</div>
                        <div class="chat-partner-status${chatPartner.isOnline ? ' online' : ''}">
                            ${chatPartner.isOnline
                                ? `<span class="online-dot"></span> Online`
                                : `Last seen ${new Date(chatPartner.lastActive).toLocaleDateString()}`}
                        </div>
                    </div>
                </div>
                ${currentUser.gender === 'male' ? `<a href="/buy-coins" class="coin-pill" title="Buy coins" aria-label="${currentUser.coins} coins, tap to buy more"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M14.5 9.5A3 3 0 0 0 9.6 11c0 2.6 4.4 1.6 4.4 4a3 3 0 0 1-4.9 1.4"/><path d="M12 7v10"/></svg> ${currentUser.coins}</a>` : ''}
            </div>
        </div>
    </nav>

    <div class="chat-layout">
        <div class="chat-messages" id="chatContainer">
            <div class="chat-inner">
                <div class="chat-safety">
                    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
                    <span>For your safety, phone numbers, emails, and contact info are automatically removed from messages.</span>
                </div>
                ${messagesHtml || `<div class="empty-state card"><div class="empty-state-icon"><svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></div><p>Start the conversation…</p></div>`}
            </div>
        </div>

        <div class="chat-input-area">
            <div class="chat-input-container">
                ${photoLockedNote}
                <div class="chat-composer">
                    <div class="chat-composer-box">
                        <div class="chat-composer-tools" role="group" aria-label="Photo attachments, photos only">
                            ${photoTools}
                        </div>
                        <div class="chat-composer-field">
                            <textarea class="chat-send-input" name="message" form="chatSendForm" rows="1" placeholder="Type a message…" autocomplete="off" enterkeyhint="send" aria-label="Message"></textarea>
                            <span class="chat-char-count" id="chatCharCount" aria-live="polite">0 symbols</span>
                        </div>
                        <button type="submit" form="chatSendForm" class="btn btn-primary chat-send-btn" aria-label="Send message" title="Send message" disabled>
                            <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
                            <span>Send</span>
                        </button>
                    </div>
                    <form id="chatSendForm" class="chat-send-row" method="POST" action="/chat/${chatPartner.id}/send"></form>
                </div>
            </div>
        </div>
    </div>

    ${(isFemaleChat && femaleAlbumPhotos.length > 0) ? `
    <div class="chat-album-modal" id="chatAlbumModal" role="dialog" aria-modal="true" aria-labelledby="chatAlbumTitle">
        <div class="chat-album-card">
            <div class="chat-album-head">
                <div>
                    <h3 id="chatAlbumTitle">Your private album</h3>
                    <p>Tap a photo to send it to ${escapeHtmlBasic(chatPartner.name)}.</p>
                </div>
                <button type="button" class="icon-button chat-album-close" onclick="closeChatAlbum()" aria-label="Close album">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
                </button>
            </div>
            <div class="chat-album-grid">
                ${femaleAlbumPhotos.map(photo => `
                    <button type="button" class="chat-album-photo" data-photo="${escapeHtmlBasic(photo.photoFile)}" onclick="selectAlbumPhoto(this.dataset.photo)" aria-label="Send photo from album">
                        <img src="/uploads/${escapeHtmlBasic(photo.photoFile)}" alt="Album photo" loading="lazy">
                    </button>
                `).join('')}
            </div>
        </div>
    </div>` : ''}

    <script>
        let lastMessageTime = ${JSON.stringify(chatMessages.length ? new Date(Math.max(...chatMessages.map(message => new Date(message.time).getTime()))).toISOString() : null)};

        function photoSrcValue(photo) {
            if (!photo) return '';
            if (/^(https?:)?\\/\\//i.test(photo) || photo.startsWith('data:') || photo.startsWith('/')) return photo;
            return '/uploads/' + photo;
        }

        function appendIncomingMessage(message) {
            if (!message || message.to !== ${currentUser.id} || message.from !== ${chatPartner.id}) return;

            const chatInner = document.querySelector('#chatContainer .chat-inner');
            if (!chatInner) return;

            const emptyState = chatInner.querySelector('.empty-state');
            if (emptyState) emptyState.remove();

            const messageKey = String(message.id || (message.from + '-' + message.time + '-' + message.type));
            const alreadyShown = Array.from(chatInner.querySelectorAll('[data-message-key]'))
                .some(element => element.dataset.messageKey === messageKey);
            if (alreadyShown) return;

            const row = document.createElement('div');
            row.className = 'msg-row received';
            row.dataset.messageKey = messageKey;

            const bubble = document.createElement('div');
            bubble.className = message.type === 'photo' ? 'message-bubble received photo-bubble' : 'message-bubble received';

            if (message.type === 'photo') {
                const frame = document.createElement('div');
                frame.className = 'photo-message-frame';
                const image = document.createElement('img');
                image.className = 'msg-photo';
                image.src = photoSrcValue(message.photoFile || '');
                image.alt = 'Shared photo';
                image.dataset.photo = message.photoFile || '';
                image.onclick = () => showLightbox(message.photoFile);
                image.onerror = () => msgPhotoFallback(image);
                frame.appendChild(image);
                bubble.appendChild(frame);
            } else {
                if (message.censored) {
                    const warning = document.createElement('div');
                    warning.className = 'msg-censored';
                    warning.textContent = 'Contact information was removed';
                    bubble.appendChild(warning);
                }

                const text = document.createElement('p');
                text.className = 'msg-text';
                text.textContent = message.text || '';
                bubble.appendChild(text);
            }

            const meta = document.createElement('div');
            meta.className = 'msg-meta';
            const timeSpan = document.createElement('span');
            timeSpan.className = 'msg-time';
            timeSpan.textContent = new Date(message.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            meta.appendChild(timeSpan);
            if (message.type === 'photo' && message.cost > 0) {
                const costSpan = document.createElement('span');
                costSpan.className = 'msg-cost';
                costSpan.textContent = '• ' + message.cost + ' coins';
                meta.appendChild(costSpan);
            }

            row.appendChild(bubble);
            row.appendChild(meta);

            const chatScroller = document.getElementById('chatContainer');
            const wasNearBottom = chatScroller &&
                (chatScroller.scrollHeight - chatScroller.scrollTop - chatScroller.clientHeight < 140);

            chatInner.appendChild(row);

            // Scroll only the message list (never the page, so the chat header
            // stays visible). Don't yank the list if the user is reading history.
            if (chatScroller && wasNearBottom) {
                chatScroller.scrollTop = chatScroller.scrollHeight;
            }
        }

        function checkForNewMessages() {
            const since = lastMessageTime ? '&since=' + encodeURIComponent(lastMessageTime) : '';
            fetch('/api/messages/check-new?partnerId=${chatPartner.id}' + since)
                .then(response => response.ok ? response.json() : null)
                .then(data => {
                    if (!data || !data.hasNewMessages) return;

                    if (data.messages.length && window.fymPlayMessageSound) {
                        // If the socket already chimed for this message a moment ago, skip the poll chime.
                        var recentlyChimed = window.fymSocketConnected && (Date.now() - (window.fymLastSoundAt || 0) < 4000);
                        if (!recentlyChimed) window.fymPlayMessageSound();
                    }
                    data.messages.forEach(appendIncomingMessage);
                    lastMessageTime = data.messages.reduce((latest, message) => {
                        return new Date(message.time) > new Date(latest) ? message.time : latest;
                    }, lastMessageTime);
                })
                .catch(() => {});
        }

        setInterval(checkForNewMessages, 5000);

        // Chat Album Modal Functions
        function openChatAlbum() {
            const modal = document.getElementById('chatAlbumModal');
            if (modal) modal.style.display = 'flex';
        }
        
        function closeChatAlbum() {
            const modal = document.getElementById('chatAlbumModal');
            if (modal) modal.style.display = 'none';
        }
        
        const chatAlbumModal = document.getElementById('chatAlbumModal');
        if (chatAlbumModal) {
            chatAlbumModal.onclick = function(e) {
                if (e.target === this) closeChatAlbum();
            };
        }
        
        function selectAlbumPhoto(photoFile) {
            if (!confirm('Send this photo?')) return;
            
            fetch('/chat/${chatPartner.id}/send-album-photo', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ photoFile: photoFile })
            })
            .then(r => r.json())
            .then(data => {
                if (data.success) {
                    closeChatAlbum();
                    location.reload();
                } else {
                    if (window.fymToast) window.fymToast(data.error || 'We could not send that photo. Please try again.', 'error');
                }
            })
            .catch(err => {
                console.error('Error:', err);
                if (window.fymToast) window.fymToast('We could not send that photo. Please try again.', 'error');
            });
        }
        
        const chatContainer = document.getElementById('chatContainer');
        if (chatContainer) {
            const jumpToLatest = () => { chatContainer.scrollTop = chatContainer.scrollHeight; };
            jumpToLatest();
            window.addEventListener('load', jumpToLatest);
            if (document.fonts && document.fonts.ready) document.fonts.ready.then(jumpToLatest).catch(() => {});
        }

        const sendForm = document.getElementById('chatSendForm') || document.querySelector('.chat-send-row');
        const sendBox = document.querySelector('textarea.chat-send-input');
        const charCount = document.getElementById('chatCharCount');
        const sendBtn = document.querySelector('.chat-send-btn');
        if (sendForm && sendBox) {
            const isTouchDevice = window.matchMedia('(hover: none) and (pointer: coarse)').matches;
            const updateCharCount = () => {
                if (!charCount) return;
                const len = sendBox.value.length;
                charCount.textContent = len + (len === 1 ? ' symbol' : ' symbols');
            };
            const updateSendState = () => {
                if (sendBtn) sendBtn.disabled = sendBox.value.trim().length === 0;
            };
            const autoGrow = () => {
                sendBox.style.height = 'auto';
                sendBox.style.height = Math.min(sendBox.scrollHeight, 96) + 'px';
                updateCharCount();
                updateSendState();
            };
            sendBox.addEventListener('input', autoGrow);
            sendBox.addEventListener('keydown', (e) => {
                if (e.key !== 'Enter') return;
                // Phone: Enter adds a new line. PC: Shift+Enter adds a new line, plain Enter sends.
                if (isTouchDevice || e.shiftKey) return;
                e.preventDefault();
                if (sendBox.value.trim()) sendForm.submit();
            });
            autoGrow();
        }

        function msgPhotoFallback(img) {
            const span = document.createElement('span');
            span.className = 'msg-photo msg-photo-fallback';
            span.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"></path><circle cx="12" cy="13" r="4"></circle></svg>';
            img.replaceWith(span);
        }

        function showLightbox(photo) {
            const overlay = document.createElement('div');
            overlay.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.9);display:flex;align-items:center;justify-content:center;z-index:3000;cursor:pointer;padding:16px;';
            const rawPhoto = String(photo || '');
            const photoUrl = /^(https?:)?\/\//i.test(rawPhoto) || /^(data:|\/)/i.test(rawPhoto) ? rawPhoto : '/uploads/' + rawPhoto;
            const lightboxImg = document.createElement('img');
            lightboxImg.src = photoUrl;
            lightboxImg.alt = 'Shared photo';
            lightboxImg.style.cssText = 'max-width:100%;max-height:100%;border-radius:16px;object-fit:contain;';
            lightboxImg.onerror = function () { this.onerror = null; this.style.background = '#f0f2f5'; this.style.minWidth = '200px'; this.style.minHeight = '200px'; };
            overlay.appendChild(lightboxImg);
            overlay.onclick = () => overlay.remove();
            document.body.appendChild(overlay);
        }
    </script>
</body>
</html>
    `);
});

// SEND MESSAGE
app.post('/chat/:userId/send', requireAuth, (req, res) => {
    const currentUser = users.find(u => u.id === req.session.userId);
    const toUserId = parseInt(req.params.userId);
    const toUser = users.find(u => u.id === toUserId);
    
    // Validate chat permissions
    if (!toUser) return res.redirect('/messages');
    if (currentUser.gender === 'male' && toUser.gender !== 'female') {
        return sendToastRedirect(req, res, 'You can only message female profiles.', 'error', '/dashboard');
    }

    // Do not deliver messages to a profile that has been switched off
    if (currentUser.gender === 'male' && !isProfileActive(toUser)) {
        return res.redirect('/messages');
    }
    
    if (currentUser.gender === 'female' && !canFemaleSeeMale(currentUser.id, toUserId)) {
        return sendToastRedirect(req, res, 'You are not authorized to message this profile.', 'error', '/dashboard');
    }
    
    // Check message limits for males
    let messageCost = 0;
    if (currentUser.gender === 'male') {
        const dailyStatus = getMaleDailyStatus(currentUser.id);
        
        if (dailyStatus.messages.freeRemaining > 0) {
            messageCost = 0;
        } else {
            if (currentUser.coins >= CONFIG.COINS_PER_MESSAGE) {
                messageCost = CONFIG.COINS_PER_MESSAGE;
                currentUser.coins -= messageCost;
            } else {
                return res.redirect('/buy-coins');
            }
        }
        
        logMessageSend(currentUser.id, toUserId, messageCost);
    }
    
    const messageText = req.body.message;
    const censorshipResult = detectContactInfo(messageText);
    
    const message = {
        from: currentUser.id,
        to: toUserId,
        type: 'text',
        text: censorshipResult.censoredText,
        originalText: messageText,
        censored: censorshipResult.hasContact,
        read: false,
        cost: messageCost,
        time: new Date()
    };
    
    messages.push(message);
    if (currentUser.gender === 'male') stopChatInvitesForRepliedMale(currentUser.id, toUserId);
    
    // Create notification for receiver
    createNotification(toUserId, 'message', `New message from ${currentUser.name}`, { fromUserId: currentUser.id });
    
    // Trigger notification sound for receiver
    const soundResult = triggerNotificationSound(toUserId);
    
    // Store sound info with the message for real-time delivery
    message.notificationSound = soundResult;

    // Deliver the saved message to an open chat immediately.
    sendRealtimeMessage(message, toUserId);
    
    // Log censorship if needed
    if (censorshipResult.hasContact) {
        censorshipLogs.push({
            id: censorshipLogs.length + 1,
            fromUserId: currentUser.id,
            fromUserName: currentUser.name,
            toUserId: toUserId,
            originalText: messageText,
            censoredText: censorshipResult.censoredText,
            timestamp: new Date(),
            status: 'pending_review'
        });
    }
    
    res.redirect(`/chat/${toUserId}`);
});

// SEND PHOTO
// Guard runs before multer so a female without admin permission can never upload
// a file from her device into the chat.
app.post('/chat/:userId/send-photo', requireAuth, (req, res, next) => {
    const currentUser = users.find(u => u.id === req.session.userId);
    const toUserId = parseInt(req.params.userId);
    if (!currentUser) return res.redirect('/login');
    if (currentUser.gender === 'female' && !isChatDeviceUploadAllowed(currentUser)) {
        const back = Number.isFinite(toUserId) ? '/chat/' + toUserId : '/messages';
        return sendToastRedirect(req, res, 'Photo uploads from your device are turned off. Choose a photo from your album instead.', 'error', back);
    }
    next();
}, upload.single('photo'), (req, res) => {
    const currentUser = users.find(u => u.id === req.session.userId);
    const toUserId = parseInt(req.params.userId);
    const toUser = users.find(u => u.id === toUserId);
    
    if (!toUser) return res.redirect('/dashboard');
    
    // Defense in depth: drop the file if a female is not allowed to upload.
    if (currentUser.gender === 'female' && !isChatDeviceUploadAllowed(currentUser)) {
        if (req.file) { try { fs.unlinkSync(req.file.path); } catch (e) {} }
        return sendToastRedirect(req, res, 'Photo uploads from your device are turned off.', 'error', '/chat/' + toUserId);
    }

    // Check if file was uploaded
    if (!req.file) {
        return sendToastRedirect(req, res, 'Please choose a photo to send.', 'error', '/chat/' + toUserId);
    }
    
    // Validate permissions
    if (currentUser.gender === 'male' && toUser.gender !== 'female') {
        return sendToastRedirect(req, res, 'You can only send photos to female profiles.', 'error', '/dashboard');
    }

    if (currentUser.gender === 'male' && !isProfileActive(toUser)) {
        return sendToastRedirect(req, res, 'This profile is currently unavailable.', 'error', '/messages');
    }
    
    if (currentUser.gender === 'female' && !canFemaleSeeMale(currentUser.id, toUserId)) {
        return sendToastRedirect(req, res, 'You are not authorized to do that.', 'error', '/dashboard');
    }

    // Photos only: audio, video and other non-image files are rejected for both genders.
    if (!isAllowedUploadedPhoto(req.file)) {
        try { fs.unlinkSync(req.file.path); } catch (e) {}
        return sendToastRedirect(req, res, 'Only photos can be sent in chat. Audio and video are not allowed.', 'error', '/chat/' + toUserId);
    }
    
    // Check photo limits for males
    let photoCost = 0;
    if (currentUser.gender === 'male') {
        const dailyStatus = getMaleDailyStatus(currentUser.id);
        
        if (dailyStatus.photos.freeRemaining > 0) {
            photoCost = 0;
        } else {
            if (currentUser.coins >= CONFIG.MALE_PHOTO_SEND_COST) {
                photoCost = CONFIG.MALE_PHOTO_SEND_COST;
                currentUser.coins -= photoCost;
            } else {
                return sendToastRedirect(req, res, 'Insufficient coins for this photo. You need ' + CONFIG.MALE_PHOTO_SEND_COST + ' coins.', 'error', '/chat/' + toUserId);
            }
        }
        
        logPhotoSend(currentUser.id, toUserId, photoCost);
    }
    
    const message = {
        from: currentUser.id,
        to: toUserId,
        type: 'photo',
        photoFile: req.file.filename,
        cost: photoCost,
        read: false,
        time: new Date()
    };
    
    messages.push(message);
    if (currentUser.gender === 'male') stopChatInvitesForRepliedMale(currentUser.id, toUserId);
    
    createNotification(toUserId, 'message', `${currentUser.name} sent you a photo`, { fromUserId: currentUser.id });
    sendRealtimeMessage(message, toUserId);
    
    res.redirect(`/chat/${toUserId}`);
});

// FEMALE: Send from album endpoint
app.post('/chat/:userId/send-album-photo', requireAuth, (req, res) => {
    const currentUser = users.find(u => u.id === req.session.userId);
    const toUserId = parseInt(req.params.userId);
    const toUser = users.find(u => u.id === toUserId);

    if (!toUser) return res.status(404).json({ success: false, error: 'User not found' });

    if (currentUser.gender !== 'female') {
        return res.status(403).json({ success: false, error: 'Only female users can send album photos.' });
    }

    if (!canFemaleSeeMale(currentUser.id, toUserId)) {
        return res.status(403).json({ success: false, error: 'Not authorized.' });
    }

    const photoFile = req.body.photoFile;
    if (!photoFile) {
        return res.status(400).json({ success: false, error: 'Please select a photo from your album.' });
    }

    const isAllowedPhoto = albums.some(album => album.femaleId === currentUser.id && album.photoFile === photoFile);
    if (!isAllowedPhoto) {
        return res.status(400).json({ success: false, error: 'This photo is not available in your album.' });
    }

    if (!isAllowedStoredPhoto(photoFile)) {
        return res.status(400).json({ success: false, error: 'Only photos can be sent in chat. Audio and video are not allowed.' });
    }

    const message = {
        from: currentUser.id,
        to: toUserId,
        type: 'photo',
        photoFile,
        read: false,
        time: new Date()
    };

    messages.push(message);
    createNotification(toUserId, 'message', `${currentUser.name} sent you a photo`, { fromUserId: currentUser.id });
    sendRealtimeMessage(message, toUserId);

    return res.json({ success: true });
});

// ==========================================
// COIN PURCHASE SYSTEM
// ==========================================

function getValidPendingPurchase(req) {
    const p = req.session && req.session.pendingPurchase;
    if (!p) return null;
    const coins = parseInt(p.coins, 10);
    const price = parseInt(p.price, 10);
    if (!Number.isInteger(coins) || !Number.isInteger(price)) return null;
    if (price < MIN_PURCHASE_USD || coins < MIN_COINS) return null;
    if (coins !== Math.round(price / COIN_PRICE)) return null;
    return { coins, price };
}

// Recursively sort object keys alphabetically (NOWPayments IPN signature spec).
function sortObjectDeep(value) {
    if (Array.isArray(value)) return value.map(sortObjectDeep);
    if (value && typeof value === 'object') {
        return Object.keys(value).sort().reduce((acc, key) => {
            acc[key] = sortObjectDeep(value[key]);
            return acc;
        }, {});
    }
    return value;
}

function getNowPaymentsIpnSecret() {
    const placeholders = ['YOUR_IPN_SECRET_FROM_NOWPAYMENTS', 'YOUR_IPN_SECRET', 'CHANGE_ME'];
    let secret = String(process.env.NOWPAYMENTS_IPN_SECRET || '').trim();
    if (!secret || placeholders.includes(secret)) {
        secret = readDotEnvValue('NOWPAYMENTS_IPN_SECRET');
        if (secret && !placeholders.includes(secret)) process.env.NOWPAYMENTS_IPN_SECRET = secret;
    }
    if (!secret || placeholders.includes(secret)) return '';
    return secret;
}

function verifyNowPaymentsSignature(payload, signature) {
    const secret = getNowPaymentsIpnSecret();
    if (!secret || !signature) return false;
    const sorted = JSON.stringify(sortObjectDeep(payload || {}));
    const expected = crypto.createHmac('sha512', secret).update(sorted).digest('hex');
    const a = Buffer.from(expected.toLowerCase(), 'utf8');
    const b = Buffer.from(String(signature).trim().toLowerCase(), 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// COIN PURCHASE PAGE - Main packages
app.get('/buy-coins', requireAuth, (req, res) => {
    const user = users.find(u => u.id === req.session.userId);
    if (user.gender === 'female') return res.redirect('/dashboard');
    
    const coinPackages = [
        { coins: 50, price: 5, popular: false, label: 'Minimum Purchase' },
        { coins: 100, price: 10, popular: false, label: 'Starter' },
        { coins: 250, price: 25, popular: true, label: 'Popular' },
        { coins: 500, price: 50, popular: false, label: 'Value Pack' },
        { coins: 1000, price: 100, popular: false, label: 'Best Value' },
        { coins: 2500, price: 250, popular: false, label: 'VIP Package' }
    ];
    
    const svgCoin = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"></circle><path d="M12 7.5v9M14.5 9.5c-.6-.7-1.4-1-2.5-1-1.2 0-2 .6-2 1.5 0 2.3 4.5 1 4.5 3.5 0 .9-.8 1.6-2 1.6-1.1 0-2-.4-2.6-1.1"></path></svg>';
    const svgCheck = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 13 4 4L19 7"/></svg>';

    const packagesHtml = coinPackages.map(pkg => `
        <div class="package-card${pkg.popular ? ' is-popular' : ''}">
            ${pkg.popular ? '<div class="package-ribbon">RECOMMENDED</div>' : ''}
            <div class="package-coin-icon">${svgCoin}</div>
            <p class="package-amount">${pkg.coins.toLocaleString()}</p>
            <p class="package-coins-label">Coins</p>
            <div class="package-price-box">
                <p class="package-price">$${pkg.price}</p>
                <p class="package-rate">$0.10 per coin</p>
            </div>
            <ul class="package-perks">
                <li>${svgCheck} Send ${pkg.coins} messages</li>
                <li>${svgCheck} View ${Math.floor(pkg.coins / 20)} profiles</li>
                <li>${svgCheck} Send ${Math.floor(pkg.coins / 10)} photos</li>
                <li>${svgCheck} No expiration</li>
            </ul>
            <form method="POST" action="/buy-coins/select">
                <input type="hidden" name="coins" value="${pkg.coins}">
                <input type="hidden" name="price" value="${pkg.price}">
                <button type="submit" class="btn ${pkg.popular ? 'btn-primary' : 'btn-outline'}">
                    ${pkg.popular ? 'Select Package' : 'Choose'}
                </button>
            </form>
        </div>
    `).join('');

    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>Buy Coins - FindYourMatch</title>
    <style>${globalStyles}</style>
</head>
<body>
    <nav class="navbar">
        <div class="container">
            <div class="nav-content">
                <a href="/" class="logo">
                    <span class="brand-mark" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>
                    </span>
                    <span>FindYourMatch</span>
                </a>
                <div class="nav-actions">
                    <span class="coin-pill" aria-label="${user.coins} coins">${svgCoin} ${user.coins}</span>
                    <a href="/dashboard" class="btn btn-primary btn-sm desktop-only">Dashboard</a>
                    <a href="/logout" class="icon-button" aria-label="Logout">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/></svg>
                    </a>
                </div>
            </div>
        </div>
    </nav>

    <section class="coin-hero">
        <div class="container">
            <h1>${svgCoin} Buy Coins</h1>
            <p class="coin-hero-sub">Only <strong>$${COIN_PRICE.toFixed(2)} per coin</strong>. Minimum purchase: <strong>$${MIN_PURCHASE_USD} (${MIN_COINS} coins)</strong></p>
            <div class="coin-stats">
                <div class="coin-stat">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H7l-4 3v-6.2A7.5 7.5 0 1 1 20 11.5Z"/></svg>
                    <span>1 coin/message</span>
                </div>
                <div class="coin-stat">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>
                    <span>20 coins/view</span>
                </div>
                <div class="coin-stat">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>
                    <span>10 coins/photo</span>
                </div>
            </div>
        </div>
    </section>

    <section class="coin-shop-shell">
        <div class="container">
            <div class="min-notice">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/></svg>
                Minimum Purchase: $${MIN_PURCHASE_USD} USD (${MIN_COINS} coins) @ $${COIN_PRICE.toFixed(2)} per coin
            </div>

            <h2 class="shop-heading">Choose Your Package</h2>
            <div class="package-grid">
                ${packagesHtml}
            </div>

            <div class="payment-card" id="paymentMethods">
                <h3>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/></svg>
                    Payment Method
                </h3>
                <p>Pay with a gift card, crypto via NOWPayments, or US bank transfer (ACH / Wire). Minimum purchase: <strong>$${MIN_PURCHASE_USD} USD</strong></p>
                <div class="payment-methods">
                    <button type="button" class="payment-chip payment-chip-button" data-pay-choice="apple"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12v8H4v-8"/><path d="M2 7h20v5H2z"/><path d="M12 22V7"/><path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7z"/><path d="M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"/></svg> Apple Gift Card ($${MIN_PURCHASE_USD}+)</button>
                    <button type="button" class="payment-chip payment-chip-button" data-pay-choice="google"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12v8H4v-8"/><path d="M2 7h20v5H2z"/><path d="M12 22V7"/><path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7z"/><path d="M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"/></svg> Google Play ($${MIN_PURCHASE_USD}+)</button>
                    <button type="button" class="payment-chip payment-chip-button" data-pay-choice="amazon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12v8H4v-8"/><path d="M2 7h20v5H2z"/><path d="M12 22V7"/><path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7z"/><path d="M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"/></svg> Amazon ($${MIN_PURCHASE_USD}+)</button>
                    <button type="button" class="payment-chip payment-chip-button" data-pay-choice="visa"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/></svg> Visa/Mastercard ($${MIN_PURCHASE_USD}+)</button>
                    <button type="button" class="payment-chip payment-chip-button" data-pay-choice="crypto"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.5 7.5h4.2a2.3 2.3 0 0 1 0 4.6H9.5zM9.5 12.1h4.8a2.4 2.4 0 0 1 0 4.8H9.5zM11 6v1.5M11 16.9V18M13.5 6v1.5M13.5 16.9V18"/></svg> Crypto (USDT / BTC / Cards via NOWPayments)</button>
                    <button type="button" class="payment-chip payment-chip-button" data-pay-choice="bank"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 9.5 12 4l9 5.5"/><path d="M5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 20h18"/></svg> US Bank Transfer (ACH / Wire)</button>
                </div>
                <p class="payment-method-hint">Tap a method to preselect it, then choose your coin package above.</p>
            </div>
        </div>
    </section>
    ${getFooter()}
    <script>
    (function () {
        var chips = document.querySelectorAll('[data-pay-choice]');
        var saved = '';
        try { saved = sessionStorage.getItem('fymCheckoutMethod') || ''; } catch (e) {}
        function setActive(v) {
            chips.forEach(function (c) { c.classList.toggle('is-active', c.getAttribute('data-pay-choice') === v); });
        }
        if (saved) setActive(saved);
        chips.forEach(function (chip) {
            chip.addEventListener('click', function () {
                var v = chip.getAttribute('data-pay-choice');
                try { sessionStorage.setItem('fymCheckoutMethod', v); } catch (e) {}
                setActive(v);
                var shop = document.querySelector('.package-grid');
                if (shop && shop.scrollIntoView) shop.scrollIntoView({ behavior: 'smooth', block: 'start' });
            });
        });
    })();
    </script>
</body>
</html>
    `);
});

// Select package and proceed to upload
app.post('/buy-coins/select', requireAuth, (req, res) => {
    const coins = parseInt(req.body.coins, 10);
    const price = parseInt(req.body.price, 10);
    const validPackage = Number.isInteger(coins) && Number.isInteger(price)
        && price >= MIN_PURCHASE_USD
        && coins >= MIN_COINS
        && coins === Math.round(price / COIN_PRICE);
    if (!validPackage) {
        return sendToastRedirect(req, res, `Minimum purchase is $${MIN_PURCHASE_USD} (${MIN_COINS} coins). Please select a valid package.`, 'error', '/buy-coins');
    }
    req.session.pendingPurchase = { coins, price };
    res.redirect('/buy-coins/upload');
});

// Checkout page (gift card upload + crypto + US bank transfer)
app.get('/buy-coins/upload', requireAuth, (req, res) => {
    const user = users.find(u => u.id === req.session.userId);
    if (user && user.gender === 'female') return res.redirect('/dashboard');
    const purchase = getValidPendingPurchase(req);
    if (!purchase) {
        if (req.session.pendingPurchase) delete req.session.pendingPurchase;
        return res.redirect('/buy-coins');
    }

    const bankFields = [
        ['Account Name', BANK_TRANSFER_DETAILS.accountName],
        ['Bank Name', BANK_TRANSFER_DETAILS.bankName],
        ['Account Number', BANK_TRANSFER_DETAILS.accountNumber],
        ['Routing Number', BANK_TRANSFER_DETAILS.routingNumber],
        ['Account Type', BANK_TRANSFER_DETAILS.accountType],
        ['Bank Address', BANK_TRANSFER_DETAILS.bankAddress]
    ];
    const svgCopy = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';
    const bankRows = bankFields.map(([label, value]) => `
        <div class="bank-detail-row">
            <div class="bank-detail-text">
                <span class="bank-detail-label">${label}</span>
                <span class="bank-detail-value">${value}</span>
            </div>
            <button type="button" class="copy-btn" data-copy="${value}" aria-label="Copy ${label}">
                ${svgCopy}<span class="copy-btn-label">Copy</span>
            </button>
        </div>
    `).join('');

    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>Checkout - FindYourMatch</title>
    <style>${globalStyles}</style>
</head>
<body>
    <nav class="navbar">
        <div class="container">
            <div class="nav-content">
                <a href="/buy-coins" class="logo">
                    <span class="brand-mark" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>
                    </span>
                    <span>FindYourMatch</span>
                </a>
                <div class="nav-actions">
                    <a href="/logout" class="icon-button" aria-label="Logout">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/></svg>
                    </a>
                </div>
            </div>
        </div>
    </nav>

    <div class="container upload-shell">
        <div class="upload-card">
            <div class="upload-head">
                <div class="standalone-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12v8H4v-8"/><path d="M2 7h20v5H2z"/><path d="M12 22V7"/><path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7z"/><path d="M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"/></svg>
                </div>
                <h2>Checkout</h2>
                <p class="upload-purchase">Purchasing <strong>${purchase.coins.toLocaleString()} coins</strong> for <strong>$${purchase.price} USD</strong></p>
                <p class="upload-rate">$${COIN_PRICE.toFixed(2)} per coin &middot; Minimum $${MIN_PURCHASE_USD}</p>
            </div>

            <div class="pay-method-section">
                <p class="pay-method-label">Choose payment method</p>
                <div class="pay-method-pills" role="tablist" aria-label="Payment method">
                    <button type="button" class="pay-pill" role="tab" data-pay-method="apple" aria-selected="false">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12v8H4v-8"/><path d="M2 7h20v5H2z"/><path d="M12 22V7"/><path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7z"/><path d="M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"/></svg>
                        Apple Gift Card
                    </button>
                    <button type="button" class="pay-pill" role="tab" data-pay-method="google" aria-selected="false">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12v8H4v-8"/><path d="M2 7h20v5H2z"/><path d="M12 22V7"/><path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7z"/><path d="M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"/></svg>
                        Google Play
                    </button>
                    <button type="button" class="pay-pill" role="tab" data-pay-method="amazon" aria-selected="false">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12v8H4v-8"/><path d="M2 7h20v5H2z"/><path d="M12 22V7"/><path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7z"/><path d="M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"/></svg>
                        Amazon
                    </button>
                    <button type="button" class="pay-pill" role="tab" data-pay-method="visa" aria-selected="false">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/></svg>
                        Visa / Mastercard
                    </button>
                    <button type="button" class="pay-pill" role="tab" data-pay-method="crypto" aria-selected="false">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.5 7.5h4.2a2.3 2.3 0 0 1 0 4.6H9.5zM9.5 12.1h4.8a2.4 2.4 0 0 1 0 4.8H9.5zM11 6v1.5M11 16.9V18M13.5 6v1.5M13.5 16.9V18"/></svg>
                        Crypto (USDT / BTC / Cards via NOWPayments)
                    </button>
                    <button type="button" class="pay-pill" role="tab" data-pay-method="bank" aria-selected="false">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 9.5 12 4l9 5.5"/><path d="M5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 20h18"/></svg>
                        US Bank Transfer (ACH / Wire)
                    </button>
                </div>
            </div>

            <section class="pay-panel" data-pay-panel="giftcard">
                <div class="auth-info-box is-info">
                    <div class="box-title">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5h6a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V6"/><path d="M9 3h6v3H9z"/><path d="M11 11h4M11 15h4"/></svg>
                        Gift Card Requirements
                    </div>
                    <ul class="auth-list">
                        <li>Gift card must be worth <strong>$${purchase.price} or more</strong></li>
                        <li>Take clear photos of the <strong>front and back</strong></li>
                        <li>Make sure the code is clearly visible</li>
                        <li>Admin will verify within 24 hours</li>
                    </ul>
                </div>

                <form method="POST" action="/buy-coins/upload" enctype="multipart/form-data">
                    <div class="form-group">
                        <label for="giftCardType">Gift Card Type *</label>
                        <select name="cardType" id="giftCardType" required>
                            <option value="">Select card type...</option>
                            <option value="Apple Gift Card">Apple Gift Card ($${purchase.price})</option>
                            <option value="Google Play">Google Play ($${purchase.price})</option>
                            <option value="Amazon">Amazon ($${purchase.price})</option>
                            <option value="Visa">Visa Gift Card ($${purchase.price})</option>
                            <option value="Mastercard">Mastercard Gift Card ($${purchase.price})</option>
                            <option value="Other">Other ($${purchase.price})</option>
                        </select>
                    </div>

                    <div class="form-group">
                        <label>Front of Card (showing value) *</label>
                        <div class="photo-drop">
                            <input type="file" name="front" accept="image/*" required id="frontInput" onchange="previewImage(this, 'frontPreview')" style="display: none;">
                            <label for="frontInput" class="photo-drop-label">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>
                                Upload Front
                            </label>
                            <div class="drop-preview" id="frontPreview"></div>
                        </div>
                    </div>

                    <div class="form-group">
                        <label>Back of Card (showing code) *</label>
                        <div class="photo-drop">
                            <input type="file" name="back" accept="image/*" required id="backInput" onchange="previewImage(this, 'backPreview')" style="display: none;">
                            <label for="backInput" class="photo-drop-label">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>
                                Upload Back
                            </label>
                            <div class="drop-preview" id="backPreview"></div>
                        </div>
                    </div>

                    <div class="upload-success">
                        You will receive <strong>${purchase.coins.toLocaleString()} coins</strong> after verification ($${COIN_PRICE.toFixed(2)} per coin)
                    </div>

                    <button type="submit" class="btn btn-primary btn-block auth-submit">Submit for Verification</button>
                </form>
            </section>

            <section class="pay-panel" data-pay-panel="crypto" hidden>
                <div class="auth-info-box is-info">
                    <div class="box-title">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.5 7.5h4.2a2.3 2.3 0 0 1 0 4.6H9.5zM9.5 12.1h4.8a2.4 2.4 0 0 1 0 4.8H9.5zM11 6v1.5M11 16.9V18M13.5 6v1.5M13.5 16.9V18"/></svg>
                        Crypto Payment via NOWPayments
                    </div>
                    <ul class="auth-list">
                        <li>Pay with <strong>USDT, BTC, or cards</strong> through NOWPayments secure checkout</li>
                        <li>Amount due: <strong>$${purchase.price} USD</strong> for <strong>${purchase.coins.toLocaleString()} coins</strong></li>
                        <li>Coins are credited automatically once your payment is confirmed</li>
                        <li>You will be redirected to NOWPayments to complete payment</li>
                    </ul>
                </div>
                <form method="POST" action="/buy-coins/crypto">
                    <button type="submit" class="btn btn-primary btn-block auth-submit">Continue to Crypto Payment</button>
                </form>
                <p class="payment-method-hint">Secure crypto checkout powered by NOWPayments.</p>
            </section>

            <section class="pay-panel" data-pay-panel="bank" hidden>
                <div class="bank-amount-box">
                    <span class="bank-amount-label">Exact amount to send</span>
                    <strong class="bank-amount-value">$${purchase.price}.00 USD</strong>
                    <span class="bank-amount-coins">${purchase.coins.toLocaleString()} coins</span>
                </div>
                <p class="bank-note">Please send via ACH or Domestic Wire.</p>
                <div class="bank-details">
                    ${bankRows}
                </div>

                <form method="POST" action="/buy-coins/bank-transfer" enctype="multipart/form-data" class="bank-proof-form">
                    <div class="form-group">
                        <label for="senderName">Sender Name (or reference) *</label>
                        <input id="senderName" type="text" name="senderName" required maxlength="120" placeholder="Name on the transfer or reference" autocomplete="name">
                    </div>
                    <div class="form-group">
                        <label for="receiptInput">Upload transfer receipt *</label>
                        <div class="photo-drop">
                            <input type="file" name="receipt" accept="image/*" required id="receiptInput" onchange="previewImage(this, 'receiptPreview')" style="display: none;">
                            <label for="receiptInput" class="photo-drop-label">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>
                                Upload Receipt
                            </label>
                            <div class="drop-preview" id="receiptPreview"></div>
                        </div>
                    </div>
                    <div class="upload-success">
                        You will receive <strong>${purchase.coins.toLocaleString()} coins</strong> after your transfer is verified.
                    </div>
                    <button type="submit" class="btn btn-primary btn-block auth-submit">Submit Transfer Proof</button>
                </form>
            </section>
        </div>
    </div>
    ${getFooter()}

    <script>
        function previewImage(input, previewId) {
            const preview = document.getElementById(previewId);
            if (input.files && input.files[0]) {
                const reader = new FileReader();
                reader.onload = function(e) {
                    preview.innerHTML = '<img src="' + e.target.result + '" alt="Receipt preview">';
                };
                reader.readAsDataURL(input.files[0]);
            }
        }

        (function () {
            var pills = document.querySelectorAll('[data-pay-method]');
            var panels = document.querySelectorAll('[data-pay-panel]');
            var cardType = document.getElementById('giftCardType');
            var cardMap = { apple: 'Apple Gift Card', google: 'Google Play', amazon: 'Amazon', visa: 'Visa' };
            function selectMethod(method) {
                if (!method) method = 'apple';
                var panelKey = (method === 'crypto' || method === 'bank') ? method : 'giftcard';
                pills.forEach(function (p) {
                    var active = p.getAttribute('data-pay-method') === method;
                    p.classList.toggle('is-active', active);
                    p.setAttribute('aria-selected', active ? 'true' : 'false');
                });
                panels.forEach(function (panel) {
                    panel.hidden = panel.getAttribute('data-pay-panel') !== panelKey;
                });
                if (panelKey === 'giftcard' && cardType && cardMap[method]) {
                    cardType.value = cardMap[method];
                }
            }
            pills.forEach(function (p) {
                p.addEventListener('click', function () { selectMethod(p.getAttribute('data-pay-method')); });
            });
            var saved = '';
            try { saved = sessionStorage.getItem('fymCheckoutMethod') || ''; } catch (e) {}
            selectMethod(saved && document.querySelector('[data-pay-method="' + saved + '"]') ? saved : 'apple');
        })();

        (function () {
            function fallbackCopy(text) {
                var ta = document.createElement('textarea');
                ta.value = text;
                ta.setAttribute('readonly', '');
                ta.style.position = 'fixed';
                ta.style.opacity = '0';
                document.body.appendChild(ta);
                ta.select();
                try { document.execCommand('copy'); } catch (e) {}
                document.body.removeChild(ta);
            }
            document.querySelectorAll('.copy-btn').forEach(function (btn) {
                btn.addEventListener('click', function () {
                    var text = btn.getAttribute('data-copy') || '';
                    var label = btn.querySelector('.copy-btn-label');
                    function done() {
                        btn.classList.add('is-copied');
                        if (label) label.textContent = 'Copied';
                        setTimeout(function () {
                            btn.classList.remove('is-copied');
                            if (label) label.textContent = 'Copy';
                        }, 1800);
                    }
                    if (navigator.clipboard && window.isSecureContext) {
                        navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text); done(); });
                    } else {
                        fallbackCopy(text);
                        done();
                    }
                });
            });
        })();
    </script>
</body>
</html>
    `);
});

// Crypto checkout: create a NOWPayments invoice and redirect the user to it.
app.post('/buy-coins/crypto', requireAuth, async (req, res) => {
    const user = users.find(u => u.id === req.session.userId);
    if (!user) return res.redirect('/login');
    const purchase = getValidPendingPurchase(req);
    if (!purchase) return res.redirect('/buy-coins');

    const apiKey = getNowPaymentsApiKey();
    if (!apiKey) {
        return sendToastRedirect(req, res, 'Crypto payments are not configured yet. Please choose another payment method.', 'error', '/buy-coins/upload');
    }

    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const orderId = `fym-${user.id}-${purchase.coins}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const invoicePayload = {
        price_amount: purchase.price,
        price_currency: 'usd',
        order_id: orderId,
        order_description: `Purchase ${purchase.coins} Coins`,
        ipn_callback_url: `${baseUrl}/api/payments/nowpayments-webhook`,
        success_url: `${baseUrl}/buy-coins/crypto/success?order_id=${encodeURIComponent(orderId)}`,
        cancel_url: `${baseUrl}/buy-coins/upload`
    };

    let invoice;
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 20000);
        const response = await fetch(NOWPAYMENTS_INVOICE_URL, {
            method: 'POST',
            headers: {
                'x-api-key': apiKey,
                'Content-Type': 'application/json',
                'Accept': 'application/json'
            },
            body: JSON.stringify(invoicePayload),
            signal: controller.signal
        });
        clearTimeout(timer);
        if (!response.ok) {
            const errText = await response.text().catch(() => '');
            throw new Error(`NOWPayments responded ${response.status}: ${errText.slice(0, 300)}`);
        }
        invoice = await response.json();
    } catch (err) {
        console.warn('NOWPayments invoice error:', err.message);
        return sendToastRedirect(req, res, 'We could not start the crypto payment right now. Please try again or choose another payment method.', 'error', '/buy-coins/upload');
    }

    if (!invoice || !invoice.invoice_url) {
        console.warn('NOWPayments invoice response missing invoice_url');
        return sendToastRedirect(req, res, 'Crypto payment could not be started. Please try again or choose another payment method.', 'error', '/buy-coins/upload');
    }

    cryptoPayments.push({
        orderId,
        userId: user.id,
        coinsAmount: purchase.coins,
        priceUsd: purchase.price,
        invoiceId: invoice.id || null,
        invoiceUrl: invoice.invoice_url,
        status: 'pending',
        credited: false,
        createdAt: new Date(),
        creditedAt: null
    });
    savePaymentsNow();
    return res.redirect(invoice.invoice_url);
});

// NOWPayments IPN webhook: verify signature and credit coins automatically.
app.post('/api/payments/nowpayments-webhook', (req, res) => {
    const signature = req.headers['x-nowpayments-sig'];
    const secret = getNowPaymentsIpnSecret();
    if (!secret) {
        console.warn('NOWPayments webhook rejected: NOWPAYMENTS_IPN_SECRET is missing or still the placeholder value.');
        return res.status(503).json({ ok: false, error: 'Webhook secret not configured' });
    }
    if (!verifyNowPaymentsSignature(req.body, signature)) {
        console.warn('NOWPayments webhook rejected: invalid signature.');
        return res.status(401).json({ ok: false, error: 'Invalid signature' });
    }

    const payload = req.body || {};
    const orderId = String(payload.order_id || '');
    let record = cryptoPayments.find(p => p.orderId === orderId);

    // Fallback if the local record was somehow lost: recover from order_id format.
    if (!record) {
        const match = orderId.match(/^fym-(\d+)-(\d+)-/);
        if (match) {
            record = {
                orderId,
                userId: parseInt(match[1], 10),
                coinsAmount: parseInt(match[2], 10),
                priceUsd: parseFloat(payload.price_amount) || 0,
                status: 'pending',
                credited: false,
                createdAt: new Date(),
                creditedAt: null
            };
            cryptoPayments.push(record);
        }
    }

    if (!record) {
        return res.status(200).json({ ok: true, ignored: true });
    }

    if (payload.payment_id) record.paymentId = String(payload.payment_id);
    const paymentStatus = String(payload.payment_status || '').toLowerCase();
    if (paymentStatus) record.status = paymentStatus;
    record.lastWebhookAt = new Date();

    if ((paymentStatus === 'finished' || paymentStatus === 'confirmed') && !record.credited) {
        const user = users.find(u => u.id === record.userId);
        const coinsToAdd = Math.floor(Number(record.coinsAmount) || 0);
        if (user && coinsToAdd > 0) {
            user.coins += coinsToAdd;
            user.isTrialActive = false;
            record.credited = true;
            record.status = 'confirmed';
            record.creditedAt = new Date();
            record.creditedCoins = coinsToAdd;
            createNotification(user.id, 'payment', `Your crypto payment was confirmed! ${coinsToAdd.toLocaleString()} coins have been added to your account.`);
            transactions.push({
                id: transactions.length + 1,
                userId: user.id,
                userEmail: user.email,
                cardType: 'Crypto (NOWPayments)',
                method: 'crypto',
                status: 'approved',
                coinsRequested: coinsToAdd,
                price: record.priceUsd || Math.round(coinsToAdd * COIN_PRICE),
                coinRate: COIN_PRICE,
                orderId: record.orderId,
                createdAt: new Date()
            });
            saveUsersNow();
        }
    }

    savePaymentsNow();
    return res.status(200).json({ ok: true });
});

// Crypto return page (coins are credited by the webhook once confirmed).
app.get('/buy-coins/crypto/success', requireAuth, (req, res) => {
    const orderId = String(req.query.order_id || '');
    const record = cryptoPayments.find(p => p.orderId === orderId);
    const credited = !!(record && record.credited);
    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>Crypto Payment - FindYourMatch</title>
    <style>${globalStyles}</style>
</head>
<body class="auth-page">
    <div class="auth-card narrow standalone-card">
        <div class="auth-success-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 13 4 4L19 7"/></svg>
        </div>
        <h2>${credited ? 'Payment Confirmed!' : 'Crypto Payment Submitted'}</h2>
        <p>
            ${credited
                ? `Your crypto payment has been confirmed and <strong>${(record.creditedCoins || record.coinsAmount).toLocaleString()} coins</strong> were added to your account.`
                : 'Once your crypto payment is confirmed on the network, your coins will be added to your account automatically and you will receive a notification.'}
        </p>
        <a href="/dashboard" class="btn btn-primary btn-block">Back to Dashboard</a>
    </div>
</body>
</html>
    `);
});

// US Bank Transfer (ACH / Wire) proof submission.
app.post('/buy-coins/bank-transfer', requireAuth, upload.single('receipt'), (req, res) => {
    const user = users.find(u => u.id === req.session.userId);
    if (!user) return res.redirect('/login');
    const purchase = getValidPendingPurchase(req);
    if (!purchase) return res.redirect('/buy-coins');

    const senderName = String(req.body.senderName || '').trim().slice(0, 120);
    if (!senderName || !req.file) {
        if (req.file && req.file.filename) {
            try { fs.unlinkSync(path.join(UPLOADS_DIR, req.file.filename)); } catch (err) {}
        }
        return sendToastRedirect(req, res, 'Please enter the sender name or reference and upload your transfer receipt.', 'error', '/buy-coins/upload');
    }

    const record = {
        id: bankTransfers.length ? Math.max(...bankTransfers.map(t => t.id || 0)) + 1 : 1,
        userId: user.id,
        userEmail: user.email,
        senderName,
        amount: purchase.price,
        coinsAmount: purchase.coins,
        receiptImage: req.file.filename,
        status: 'pending',
        createdAt: new Date(),
        reviewedAt: null
    };
    bankTransfers.push(record);
    savePaymentsNow();
    delete req.session.pendingPurchase;

    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>Transfer Proof Submitted - FindYourMatch</title>
    <style>${globalStyles}</style>
</head>
<body class="auth-page">
    <div class="auth-card narrow standalone-card">
        <div class="auth-success-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 13 4 4L19 7"/></svg>
        </div>
        <h2>Transfer Proof Submitted!</h2>
        <p>
            Thanks! We received your bank transfer proof for <strong>$${record.amount} USD</strong>.
            Your <strong>${record.coinsAmount.toLocaleString()} coins</strong> will be added once our team verifies the transfer.
        </p>
        <a href="/dashboard" class="btn btn-primary btn-block">Back to Dashboard</a>
        <p class="auth-footer-link" style="margin-top:14px;"><a href="/buy-coins">Back to Buy Coins</a></p>
    </div>
</body>
</html>
    `);
});

// Process gift card upload
app.post('/buy-coins/upload', requireAuth, upload.fields([{ name: 'front' }, { name: 'back' }]), (req, res) => {
    const user = users.find(u => u.id === req.session.userId);
    const purchase = req.session.pendingPurchase;
    
    if (!purchase) {
        return res.redirect('/buy-coins');
    }
    
    // Validate minimum purchase
    if (purchase.coins < MIN_COINS || purchase.price < MIN_PURCHASE_USD) {
        delete req.session.pendingPurchase;
        return sendToastRedirect(req, res, `Minimum purchase is $${MIN_PURCHASE_USD} (${MIN_COINS} coins). Please select a valid package.`, 'error', '/buy-coins');
    }
    
    if (!req.files.front || !req.files.back) {
        return sendToastRedirect(req, res, 'Both front and back images are required.', 'error', '/buy-coins/upload');
    }
    
    transactions.push({
        id: transactions.length + 1,
        userId: user.id,
        userEmail: user.email,
        cardType: req.body.cardType,
        frontImage: req.files.front[0].filename,
        backImage: req.files.back[0].filename,
        status: 'pending',
        coinsRequested: purchase.coins,
        price: purchase.price,
        coinRate: COIN_PRICE,
        createdAt: new Date()
    });
    
    delete req.session.pendingPurchase;
    
    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>Submitted - FindYourMatch</title>
    <style>${globalStyles}</style>
</head>
<body class="auth-page">
    <div class="auth-card narrow standalone-card">
        <div class="auth-success-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 13 4 4L19 7"/></svg>
        </div>
        <h2>Submitted Successfully!</h2>
        <p>
            Your gift card is being verified by our team.<br>
            <strong>${purchase.coins.toLocaleString()} coins</strong> will be added to your account within 24 hours ($0.10 per coin).
        </p>
        <a href="/dashboard" class="btn btn-primary btn-block">Back to Dashboard</a>
    </div>
</body>
</html>
    `);
});

// OLD UPLOAD PROOF - Redirect to new system
app.get('/upload-proof', requireAuth, (req, res) => {
    res.redirect('/buy-coins');
});

// LOGOUT
app.get('/logout', (req, res) => {
    const user = users.find(u => u.id === req.session.userId);
    if (user) {
        user.isOnline = false;
        user.lastActive = new Date();
        userSessions.delete(user.id);
    }
    req.session.destroy();
    res.redirect('/');
});

// ==========================================
// ADMIN ROUTES
// ==========================================

app.get('/admin', requireAdmin, (req, res) => {
    const adminUser = users.find(u => u.role === 'admin' && u.id === req.session.userId) || users.find(u => u.role === 'admin') || { photos: [], photo: null };
    if (!Array.isArray(adminUser.photos)) adminUser.photos = [];
    const stats = {
        total: users.filter(u => u.role === 'user').length,
        males: users.filter(u => u.gender === 'male' && u.role === 'user').length,
        females: users.filter(u => u.gender === 'female' && u.role === 'user').length,
        online: users.filter(u => u.isOnline && u.role === 'user').length,
        pending: transactions.filter(t => t.status === 'pending').length + bankTransfers.filter(t => t.status === 'pending').length,
        reports: reports.filter(r => r.status === 'pending').length,
        censorshipAlerts: censorshipLogs.filter(c => c.status === 'pending_review').length
    };
    const inviteFemales = users.filter(u => u.role === 'user' && u.gender === 'female');
    const adminInviteRows = inviteFemales.map(f => {
        const active = !f.invitesPaused;
        const activeInvites = chatInvites.filter(inv => Number(inv.femaleId) === f.id && inv.active).length;
        return `
            <form method="POST" action="/admin/invites/toggle-pause" class="assign-toggle-row admin-invite-toggle-row js-switch-form${active ? '' : ' is-off'}" data-female-id="${f.id}" data-on-toast="${escapeHtmlBasic(f.name)} invite sending resumed" data-off-toast="${escapeHtmlBasic(f.name)} invite sending paused">
                <input type="hidden" name="femaleId" value="${f.id}">
                <input type="hidden" name="enabled" value="${active ? '0' : '1'}">
                <div class="avatar-placeholder">
                    ${mainPhoto(f) ? `<img src="${photoSrc(f)}" alt="${escapeHtmlBasic(f.name)}" onerror="this.style.display='none';">` : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="3.5"></circle><path d="M4.5 20c.6-3.5 3.3-5.5 7.5-5.5s6.9 2 7.5 5.5"></path></svg>'}
                </div>
                <div class="assign-toggle-info">
                    <strong>${escapeHtmlBasic(f.name)}, ${f.age}</strong>
                    <span>${active ? 'Invites active' : 'Invites paused'} &middot; ${activeInvites} active invite${activeInvites === 1 ? '' : 's'}</span>
                </div>
                <button type="submit" class="switch${active ? ' is-on' : ''}" role="switch" aria-checked="${active ? 'true' : 'false'}" aria-label="${active ? 'Pause' : 'Resume'} invite sending for ${escapeHtmlBasic(f.name)}" title="${active ? 'Pause' : 'Resume'} invite sending">
                    <span class="switch-track"></span>
                </button>
                <a href="/admin/invites?femaleId=${f.id}" class="btn btn-xs btn-outline admin-invite-manage">Manage</a>
            </form>`;
    }).join('');

    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#1b1f3a">
    <title>Admin Dashboard - FindYourMatch</title>
    <style>${globalStyles}</style>
</head>
<body>
    ${renderAdminNav('dashboard')}

    <div class="container admin-shell">
        <div class="admin-head">
            <h2 class="admin-title">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 13h6V4H4zM14 20h6v-9h-6zM4 20h6v-4H4zM14 8h6V4h-6z"/></svg>
                Dashboard Overview
            </h2>
            <p class="admin-subtitle">Monitor users, payments, reports and moderation across the platform.</p>
        </div>

        <div class="card" style="margin-bottom: 24px; padding: 24px;">
            <h3 style="margin-top: 0; margin-bottom: 12px; font-size: 18px; display: flex; align-items: center; gap: 8px;">
                <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>
                My Profile Pictures (${adminUser.photos.length}/${CONFIG.MAX_PROFILE_PHOTOS})
            </h3>
            <p style="color: var(--md-on-surface-variant); font-size: 13px; margin-bottom: 16px;">Add or remove your admin profile pictures.</p>
            <div class="photo-gallery" style="margin-bottom: 16px;">
                ${adminUser.photos.map((photo, idx) => `
                    <div class="photo-item">
                        <img src="${photoSrcValue(photo)}" alt="Admin photo ${idx + 1}" onerror="this.style.display='none'; this.nextElementSibling.style.display='grid';">
                        <div class="photo-item-fallback" style="display:none;"><svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg></div>
                        <form method="POST" action="/admin/photos/delete">
                            <input type="hidden" name="photo" value="${photo}">
                            <button type="submit" class="remove-btn" aria-label="Delete photo">
                                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
                            </button>
                        </form>
                        ${idx === 0 ? '<span class="photo-main-badge">Main</span>' : ''}
                    </div>
                `).join('')}
            </div>
            ${adminUser.photos.length < CONFIG.MAX_PROFILE_PHOTOS ? `
                <form method="POST" action="/admin/photos" enctype="multipart/form-data" class="photo-upload-form">
                    <input type="file" name="photos" accept="image/*" multiple required>
                    <button type="submit" class="btn btn-primary btn-sm">Add Photos</button>
                </form>
            ` : '<p class="settings-note">Maximum photos reached.</p>'}
        </div>

        <div class="grid grid-4" style="margin-bottom: 24px;">
            <div class="stats-card has-icon">
                <div class="stat-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3.2"/><path d="M2.5 20c.6-3.4 3.2-5.2 6.5-5.2s5.9 1.8 6.5 5.2"/><path d="M17 11a3 3 0 1 0-1.5-5.6"/><path d="M18.5 20c-.3-2-1-3.6-2-4.7 2.9.2 5 2 5.5 4.7z"/></svg></div>
                <div class="stats-number">${stats.total}</div>
                <div class="stats-label">Total Users</div>
            </div>
            <div class="stats-card has-icon">
                <div class="stat-icon is-female"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="9" r="5"/><path d="M12 14v8M9 19h6"/></svg></div>
                <div class="stats-number" style="color: var(--md-secondary);">${stats.females}</div>
                <div class="stats-label">Female Users</div>
            </div>
            <div class="stats-card has-icon">
                <div class="stat-icon is-male"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10" cy="14" r="5"/><path d="M14 10 20 4M15 4h5v5"/></svg></div>
                <div class="stats-number" style="color: #1d4fd0;">${stats.males}</div>
                <div class="stats-label">Male Users</div>
            </div>
            <div class="stats-card has-icon">
                <div class="stat-icon is-online"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2"/></svg></div>
                <div class="stats-number" style="color: var(--md-success);">${stats.online}</div>
                <div class="stats-label">Online Now</div>
            </div>
        </div>

        <div class="grid grid-3">
            <div class="stats-card has-icon">
                <div class="stat-icon is-warning"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/></svg></div>
                <div class="stats-number" style="color: #b26a00;">${stats.pending}</div>
                <div class="stats-label" style="margin-bottom: 15px;">Pending Payments</div>
                <a href="/admin/transactions" class="btn btn-warning btn-sm">Review Payments</a>
            </div>
            <div class="stats-card has-icon">
                <div class="stat-icon is-danger"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/></svg></div>
                <div class="stats-number" style="color: var(--md-danger);">${stats.reports}</div>
                <div class="stats-label" style="margin-bottom: 15px;">Pending Reports</div>
                <a href="/admin/reports" class="btn btn-danger btn-sm">Review Reports</a>
            </div>
            <div class="stats-card has-icon">
                <div class="stat-icon is-purple"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 4 6v6c0 5 3.4 7.8 8 9 4.6-1.2 8-4 8-9V6z"/><path d="m9 12 2 2 4-4"/></svg></div>
                <div class="stats-number" style="color: #7b1fa2;">${stats.censorshipAlerts}</div>
                <div class="stats-label" style="margin-bottom: 15px;">Censorship Alerts</div>
                <a href="/admin/censorship" class="btn btn-primary btn-sm">View Alerts</a>
            </div>
        </div>

        <div class="admin-card" style="margin-bottom:24px;">
            <h3 class="detail-title" style="margin-top:0;display:flex;align-items:center;gap:8px;">
                <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H7l-4 3v-6.2A7.5 7.5 0 1 1 20 11.5Z"/></svg>
                Recurring Chat Invites
            </h3>
            <p class="admin-subtitle" style="margin-bottom:14px;">Pause or resume automatic invites for each female profile, then manage the messages she sends to online gentlemen.</p>
            ${adminInviteRows || '<p class="assign-empty">No female profiles yet.</p>'}
            <div style="margin-top:14px;">
                <a href="/admin/invites" class="btn btn-primary btn-sm">Manage All Invites</a>
            </div>
        </div>

        <div class="admin-quicknav">
            <a href="/admin/invites" class="btn btn-warning btn-lg">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H7l-4 3v-6.2A7.5 7.5 0 1 1 20 11.5Z"/></svg>
                Chat Invites
            </a>
            <a href="/admin/referrals" class="btn btn-info btn-lg">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.1 0l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1"/><path d="M14 11a5 5 0 0 0-7.1 0l-2 2A5 5 0 0 0 12 20.1l1.1-1.1"/></svg>
                Referral Links
            </a>
            <a href="/admin/fraud-logs" class="btn btn-danger btn-lg">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 4 6v6c0 5 3.4 7.8 8 9 4.6-1.2 8-4 8-9V6z"/><path d="M12 8v5M12 16h.01"/></svg>
                Fraud Logs
            </a>
            <a href="/admin/users" class="btn btn-primary btn-lg">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3.2"/><path d="M2.5 20c.6-3.4 3.2-5.2 6.5-5.2s5.9 1.8 6.5 5.2"/></svg>
                Manage All Users
            </a>
            <a href="/admin/assignments" class="btn btn-success btn-lg">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6M22 11h-6"/></svg>
                Manage Assignments
            </a>
            <a href="/admin/chats" class="btn btn-warning btn-lg">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H7l-4 3v-6.2A7.5 7.5 0 1 1 20 11.5Z"/></svg>
                Chat Monitor
            </a>
            <a href="/admin/notifications" class="btn btn-info btn-lg">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 11v2a1 1 0 0 0 1 1h2l3.5 3.5a1 1 0 0 0 1.7-.7V7.2a1 1 0 0 0-1.7-.7L6 10H4a1 1 0 0 0-1 1Z"/><path d="M16 8.5a4 4 0 0 1 0 7"/><path d="M18.5 6a7.5 7.5 0 0 1 0 12"/></svg>
                Notifications
            </a>
        </div>
    </div>
    ${renderSwitchScript()}
</body>
</html>
    `);
});

// ==========================================
// ADMIN: REFERRAL LINKS
// ==========================================
function getReferralBaseUrl(req) {
    const configured = String(process.env.APP_BASE_URL || '').trim();
    if (configured) return configured.replace(/\/+$/, '');
    const proto = String((req.headers && req.headers['x-forwarded-proto']) || req.protocol || 'http').split(',')[0].trim();
    const host = (req.headers && req.headers.host) || req.get('host') || 'localhost';
    return (proto + '://' + host).replace(/\/+$/, '');
}

function generateReferralCode(promoterName) {
    let base = String(promoterName || 'PROMO').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10) || 'PROMO';
    let candidate = base;
    let attempts = 0;
    while (findReferralLinkByCode(candidate) && attempts < 50) {
        candidate = base + crypto.randomBytes(2).toString('hex').toUpperCase();
        attempts++;
    }
    if (findReferralLinkByCode(candidate)) candidate = base + Date.now().toString(36).toUpperCase().slice(-4);
    return candidate;
}

app.get('/admin/referrals', requireAdmin, (req, res) => {
    const baseUrl = getReferralBaseUrl(req);
    const sortedLinks = referralLinks.slice().sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    const rows = sortedLinks.map(link => {
        const shareUrl = baseUrl + '/?ref=' + encodeURIComponent(link.code);
        const active = link.is_active !== false;
        return `
            <tr>
                <td><strong>${escapeHtmlBasic(link.promoter_name)}</strong></td>
                <td class="ref-url-cell">
                    <div style="display:flex;align-items:flex-start;gap:8px;flex-wrap:wrap;">
                        <span class="ref-url" style="word-break:break-all;font-family:monospace;font-size:12.5px;flex:1;min-width:180px;">${escapeHtmlBasic(shareUrl)}</span>
                        <button type="button" class="btn btn-xs btn-primary js-copy-ref" data-url="${escapeHtmlAttribute(shareUrl)}">Copy</button>
                    </div>
                </td>
                <td>${Number(link.clicks) || 0}</td>
                <td>${Number(link.signups_count) || 0}</td>
                <td>
                    <form method="POST" action="/admin/referrals/${link.id}/toggle" class="js-switch-form${active ? '' : ' is-off'}" data-on-toast="${escapeHtmlAttribute(link.promoter_name)} link turned on" data-off-toast="${escapeHtmlAttribute(link.promoter_name)} link turned off">
                        <input type="hidden" name="enabled" value="${active ? '0' : '1'}">
                        <button type="submit" class="switch${active ? ' is-on' : ''}" role="switch" aria-checked="${active ? 'true' : 'false'}" aria-label="Turn ${escapeHtmlAttribute(link.promoter_name)} referral link ${active ? 'off' : 'on'}">
                            <span class="switch-track"></span>
                        </button>
                    </form>
                </td>
                <td>
                    <form method="POST" action="/admin/referrals/${link.id}/delete" onsubmit="return confirm('Delete this referral link?');">
                        <button type="submit" class="btn btn-xs btn-danger">Delete</button>
                    </form>
                </td>
            </tr>`;
    }).join('');

    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#232849">
    <title>Referral Links - Admin</title>
    <style>${globalStyles}</style>
</head>
<body>
    ${renderAdminNav('referrals')}
    <div class="container admin-shell">
        <div class="admin-head">
            <h2 class="admin-title">
                <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.1 0l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1"/><path d="M14 11a5 5 0 0 0-7.1 0l-2 2A5 5 0 0 0 12 20.1l1.1-1.1"/></svg>
                Referral Links
            </h2>
            <p class="admin-subtitle">Generate shareable promoter links, then track clicks and verified signups.</p>
        </div>

        <div class="admin-card" style="margin-bottom:24px;">
            <h3 class="detail-title" style="margin-top:0;">Generate New Link</h3>
            <form method="POST" action="/admin/referrals/create" class="filter-form">
                <div class="form-group">
                    <label>Promoter Name *</label>
                    <input type="text" name="promoter_name" maxlength="60" placeholder="e.g. Ada Promotions" required>
                </div>
                <div class="form-group">
                    <label>Custom Code (optional)</label>
                    <input type="text" name="custom_code" maxlength="40" placeholder="Auto-generated if left blank">
                </div>
                <div class="filter-actions">
                    <button type="submit" class="btn btn-primary">Generate Link</button>
                </div>
            </form>
        </div>

        <div class="table-wrap">
            <table class="data-table">
                <thead>
                    <tr>
                        <th>Promoter Name</th>
                        <th>Shareable URL</th>
                        <th>Clicks</th>
                        <th>Signups</th>
                        <th>Active</th>
                        <th>Actions</th>
                    </tr>
                </thead>
                <tbody>
                    ${rows || '<tr class="empty-row"><td colspan="6">No referral links yet. Generate one above.</td></tr>'}
                </tbody>
            </table>
        </div>
    </div>
    ${renderSwitchScript()}
    <script>
    (function () {
        function copyText(text) {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                return navigator.clipboard.writeText(text).then(function () { return true; }).catch(function () { return legacyCopy(text); });
            }
            return Promise.resolve(legacyCopy(text));
        }
        function legacyCopy(text) {
            try {
                var ta = document.createElement('textarea');
                ta.value = text;
                ta.setAttribute('readonly', '');
                ta.style.position = 'fixed';
                ta.style.top = '-1000px';
                document.body.appendChild(ta);
                ta.select();
                var ok = document.execCommand('copy');
                document.body.removeChild(ta);
                return ok;
            } catch (e) { return false; }
        }
        document.querySelectorAll('.js-copy-ref').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var url = btn.getAttribute('data-url') || '';
                copyText(url).then(function (ok) {
                    if (window.fymToast) window.fymToast(ok ? 'Referral link copied!' : 'Could not copy. Press and hold the link to copy.', ok ? 'success' : 'error');
                });
            });
        });
    })();
    </script>
</body>
</html>
    `);
});

app.post(['/admin/referrals/create', '/admin/referrals/generate'], requireAdmin, (req, res) => {
    const promoterName = String(req.body.promoter_name || '').trim().slice(0, 60);
    const customRaw = normalizeReferralCode(req.body.custom_code || req.body.code || '');
    if (!promoterName) {
        return sendToastRedirect(req, res, 'Please enter the promoter name.', 'error', '/admin/referrals');
    }
    if (String(req.body.custom_code || '').trim() && !customRaw) {
        return sendToastRedirect(req, res, 'Custom code can only use letters, numbers, hyphens and underscores.', 'error', '/admin/referrals');
    }
    let code = customRaw;
    if (code) {
        if (findReferralLinkByCode(code)) {
            return sendToastRedirect(req, res, 'That custom code is already in use. Please choose another.', 'error', '/admin/referrals');
        }
    } else {
        code = generateReferralCode(promoterName);
    }
    const link = {
        id: referralLinkIdCounter++,
        promoter_name: promoterName,
        code,
        slug: code,
        clicks: 0,
        signups_count: 0,
        is_active: true,
        created_at: new Date()
    };
    referralLinks.push(link);
    saveReferralLinksNow();
    return sendToastRedirect(req, res, 'Referral link generated for ' + promoterName + '.', 'success', '/admin/referrals');
});

app.post('/admin/referrals/:id/toggle', requireAdmin, (req, res) => {
    const link = referralLinks.find(l => l.id === parseInt(req.params.id, 10));
    if (!link) {
        if (wantsJsonResponse(req)) return res.status(404).json({ ok: false, error: 'Link not found' });
        return res.redirect('/admin/referrals');
    }
    const raw = req.body.enabled;
    let enabled;
    if (raw === undefined) enabled = link.is_active === false;
    else enabled = raw === '1' || raw === 'on' || raw === 'true';
    link.is_active = enabled;
    saveReferralLinksNow();
    if (wantsJsonResponse(req)) return res.json({ ok: true, active: enabled });
    res.redirect('/admin/referrals');
});

app.post('/admin/referrals/:id/delete', requireAdmin, (req, res) => {
    const idx = referralLinks.findIndex(l => l.id === parseInt(req.params.id, 10));
    if (idx > -1) {
        referralLinks.splice(idx, 1);
        saveReferralLinksNow();
    }
    return sendToastRedirect(req, res, 'Referral link deleted.', 'success', '/admin/referrals');
});

// ==========================================
// ADMIN: FRAUD LOGS (BLOCKED MALE SIGNUPS)
// ==========================================
app.get('/admin/fraud-logs', requireAdmin, (req, res) => {
    const entries = blockedAttempts.slice().sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    const rows = entries.map(entry => {
        const vpnLabel = entry.is_vpn === true ? 'VPN / Proxy' : (entry.is_vpn === false ? 'Clean' : 'Unknown');
        const vpnClass = entry.is_vpn === true ? 'is-blocked' : (entry.is_vpn === false ? 'is-approved' : 'is-pending');
        return `
            <tr>
                <td>
                    <strong>${escapeHtmlBasic(entry.promoter_name || 'Direct / Organic')}</strong>
                    <div class="table-user-sub">${escapeHtmlBasic(entry.ip_address || '')}</div>
                </td>
                <td>${escapeHtmlBasic(entry.detected_country || 'Unknown')}</td>
                <td>${escapeHtmlBasic(entry.timezone || 'Unknown')}</td>
                <td><span class="status-chip ${vpnClass}">${escapeHtmlBasic(vpnLabel)}</span></td>
                <td>
                    <div>${escapeHtmlBasic(entry.reason || '')}</div>
                    <div class="table-user-sub">${new Date(entry.created_at).toLocaleString()}</div>
                </td>
            </tr>`;
    }).join('');

    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#232849">
    <title>Fraud Logs - Admin</title>
    <style>${globalStyles}</style>
</head>
<body>
    ${renderAdminNav('fraud-logs')}
    <div class="container admin-shell">
        <div class="admin-head">
            <h2 class="admin-title">
                <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 4 6v6c0 5 3.4 7.8 8 9 4.6-1.2 8-4 8-9V6z"/><path d="M12 8v5M12 16h.01"/></svg>
                Fraud Logs
            </h2>
            <p class="admin-subtitle">${entries.length} blocked male sign-up attempt${entries.length === 1 ? '' : 's'} recorded by the anti-fraud gate.</p>
        </div>
        <div class="table-wrap">
            <table class="data-table">
                <thead>
                    <tr>
                        <th>Promoter Name</th>
                        <th>Country</th>
                        <th>Timezone</th>
                        <th>VPN Status</th>
                        <th>Reason</th>
                    </tr>
                </thead>
                <tbody>
                    ${rows || '<tr class="empty-row"><td colspan="5">No blocked attempts yet.</td></tr>'}
                </tbody>
            </table>
        </div>
    </div>
</body>
</html>
    `);
});

// ==========================================
// ADMIN: RECURRING CHAT INVITES
// ==========================================
function renderInviteMaleOptions(males, selectedId) {
    const sorted = males.slice().sort((a, b) => (b.isOnline ? 1 : 0) - (a.isOnline ? 1 : 0) || String(a.name).localeCompare(String(b.name)));
    const current = selectedId ? String(selectedId) : '';
    return '<option value="">All assigned active males</option>' + sorted.map(m =>
        `<option value="${m.id}"${String(m.id) === current ? ' selected' : ''}>${escapeHtmlBasic(m.name)} (${m.isOnline ? 'Online' : 'Offline'})</option>`
    ).join('');
}

app.get('/admin/invites', requireAdmin, (req, res) => {
    const selectedFemaleId = parseInt(req.query.femaleId, 10);
    const females = users.filter(u => u.role === 'user' && u.gender === 'female');
    const males = users.filter(u => u.role === 'user' && u.gender === 'male' && !u.isBlocked && isProfileActive(u));

    const femaleSections = females.map(female => {
        const invites = chatInvites.filter(inv => Number(inv.femaleId) === female.id);
        const active = !female.invitesPaused;
        const inviteCards = invites.map(inv => {
            const targetMale = inv.maleId ? users.find(u => u.id === Number(inv.maleId)) : null;
            return `
            <div class="admin-card" style="padding:16px;margin-bottom:12px;${selectedFemaleId === female.id ? '' : ''}" id="invite-${inv.id}">
                <form method="POST" action="/admin/invites/${inv.id}/edit" style="display:flex;flex-direction:column;gap:12px;">
                    <input type="hidden" name="femaleId" value="${female.id}">
                    <div class="form-group" style="margin:0;">
                        <label>Invite message</label>
                        <textarea name="message" rows="2" required maxlength="1000">${escapeHtmlBasic(inv.message || '')}</textarea>
                    </div>
                    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;">
                        <div class="form-group" style="margin:0;">
                            <label>Send to</label>
                            <select name="maleId">${renderInviteMaleOptions(males, inv.maleId)}</select>
                        </div>
                        <div class="form-group" style="margin:0;">
                            <label>Every (minutes)</label>
                            <input type="number" name="intervalMinutes" min="1" max="10080" value="${Math.max(1, Number(inv.intervalMinutes) || CHAT_INVITE_DEFAULT_INTERVAL_MINUTES)}">
                        </div>
                        <div class="form-group" style="margin:0;">
                            <label>Status</label>
                            <label class="admin-invite-check">
                                <input type="checkbox" name="active" value="1" ${inv.active ? 'checked' : ''}> Active (sending)
                            </label>
                        </div>
                    </div>
                    <div class="table-user-sub">
                        ${targetMale ? 'Target: ' + escapeHtmlBasic(targetMale.name) : 'Target: all assigned active males'} &middot;
                        Sent ${Number(inv.sentCount) || 0} &middot;
                        Last sent: ${inv.lastSentAt ? new Date(inv.lastSentAt).toLocaleString() : 'Never'} &middot;
                        Next run: ${inv.active && inv.nextRunAt ? new Date(inv.nextRunAt).toLocaleString() : 'Paused'}
                        ${targetMale && hasMaleRepliedToFemale(targetMale.id, female.id) ? ' &middot; <strong>He replied &mdash; invites turned off for him</strong>' : ''}
                    </div>
                    <div style="display:flex;gap:8px;flex-wrap:wrap;">
                        <button type="submit" class="btn btn-primary btn-sm">Save Changes</button>
                        <button type="submit" formaction="/admin/invites/${inv.id}/send-now" formmethod="POST" class="btn btn-outline btn-sm">Send Now</button>
                        <button type="submit" formaction="/admin/invites/${inv.id}/delete" formmethod="POST" class="btn btn-danger btn-sm" onclick="return confirm('Remove this invite?');">Remove Invite</button>
                    </div>
                </form>
            </div>`;
        }).join('');

        return `
        <div class="admin-card" id="female-${female.id}" style="margin-bottom:24px;${selectedFemaleId === female.id ? 'border:2px solid var(--md-primary);' : ''}">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:12px;">
                <div>
                    <h3 class="detail-title" style="margin:0;">${escapeHtmlBasic(female.name)}, ${female.age}</h3>
                    <p class="admin-subtitle" style="margin:4px 0 0;">ID ${female.displayId || female.id} &middot; ${active ? 'Invite sending active' : 'Invite sending paused'} &middot; ${invites.length} invite${invites.length === 1 ? '' : 's'} configured</p>
                </div>
                <form method="POST" action="/admin/invites/toggle-pause" class="js-switch-form${active ? '' : ' is-off'}" data-on-toast="${escapeHtmlAttribute(female.name)} invite sending resumed" data-off-toast="${escapeHtmlAttribute(female.name)} invite sending paused">
                    <input type="hidden" name="femaleId" value="${female.id}">
                    <input type="hidden" name="enabled" value="${active ? '0' : '1'}">
                    <input type="hidden" name="redirect" value="/admin/invites?femaleId=${female.id}">
                    <span class="profile-state-label">${active ? 'Invites ON' : 'Invites PAUSED'}</span>
                    <button type="submit" class="switch${active ? ' is-on' : ''}" role="switch" aria-checked="${active ? 'true' : 'false'}" aria-label="${active ? 'Pause' : 'Resume'} invites for ${escapeHtmlAttribute(female.name)}">
                        <span class="switch-track"></span>
                    </button>
                </form>
            </div>
            ${inviteCards || '<p class="assign-empty">No invites yet. Add one below.</p>'}
            <div class="admin-card" style="padding:16px;background:var(--md-surface-container-lowest, #fafafa);">
                <h4 style="margin:0 0 12px;">Add Invite from ${escapeHtmlBasic(female.name)}</h4>
                <form method="POST" action="/admin/invites/add" style="display:flex;flex-direction:column;gap:12px;">
                    <input type="hidden" name="femaleId" value="${female.id}">
                    <div class="form-group" style="margin:0;">
                        <label>Invite messages * <span style="font-weight:600;color:var(--md-on-surface-variant);">(one per line — add as many as you want at once)</span></label>
                        <textarea name="messages" rows="5" placeholder="Write one flirty invite per line (use {male} for his name)...&#10;{male}, you look like trouble in the best way. What's your idea of a perfect first date?&#10;I have a feeling we'd laugh a lot. What makes you smile?" required maxlength="10000"></textarea>
                        <p class="table-user-sub" style="margin:6px 0 0;">Each line becomes its own invite. Active invites are sent right away to the selected men and repeat automatically on schedule.</p>
                    </div>
                    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;">
                        <div class="form-group" style="margin:0;">
                            <label>Send to</label>
                            <select name="maleId">${renderInviteMaleOptions(males, null)}</select>
                        </div>
                        <div class="form-group" style="margin:0;">
                            <label>Every (minutes)</label>
                            <input type="number" name="intervalMinutes" min="1" max="10080" value="${CHAT_INVITE_DEFAULT_INTERVAL_MINUTES}">
                        </div>
                        <div class="form-group" style="margin:0;">
                            <label>Status</label>
                            <label class="admin-invite-check">
                                <input type="checkbox" name="active" value="1" checked> Active (sending)
                            </label>
                        </div>
                    </div>
                    <div>
                        <button type="submit" class="btn btn-success btn-sm">Add Invite(s)</button>
                    </div>
                </form>
            </div>
        </div>`;
    }).join('');

    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#232849">
    <title>Chat Invites - Admin</title>
    <style>${globalStyles}</style>
</head>
<body>
    ${renderAdminNav('invites')}
    <div class="container admin-shell">
        <div class="admin-head">
            <h2 class="admin-title">
                <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H7l-4 3v-6.2A7.5 7.5 0 1 1 20 11.5Z"/></svg>
                Recurring Chat Invites
            </h2>
            <p class="admin-subtitle">Add as many recurring invite messages as you want for each female profile. Invites follow up every 15 minutes when a man does not reply; once he replies and starts a conversation, automatic invites from that female to him turn off. Offline males still receive them in their inbox.</p>
        </div>
        ${femaleSections || '<div class="admin-card"><div class="empty-state"><h2>No female profiles yet</h2><p>Invites can be managed once female accounts exist.</p></div></div>'}
    </div>
    ${renderSwitchScript()}
</body>
</html>
    `);
});

app.post('/admin/invites/toggle-pause', requireAdmin, (req, res) => {
    const femaleId = parseInt(req.body.femaleId, 10);
    const female = users.find(u => u.id === femaleId && u.role === 'user' && u.gender === 'female');
    if (!female) {
        if (wantsJsonResponse(req)) return res.status(404).json({ ok: false, error: 'Female profile not found' });
        return res.redirect('/admin');
    }
    const raw = req.body.enabled;
    let active;
    if (raw === undefined) active = !!female.invitesPaused;
    else active = raw === '1' || raw === 'on' || raw === 'true';
    female.invitesPaused = !active;
    scheduleSaveUsers();
    if (active) processDueChatInvites();
    if (wantsJsonResponse(req)) return res.json({ ok: true, active });
    res.redirect(safeLocalRedirect(req.body.redirect, '/admin'));
});

app.post('/admin/invites/add', requireAdmin, (req, res) => {
    const femaleId = parseInt(req.body.femaleId, 10);
    const female = users.find(u => u.id === femaleId && u.role === 'user' && u.gender === 'female');
    const back = '/admin/invites?femaleId=' + (Number.isFinite(femaleId) ? femaleId : '');
    if (!female) return sendToastRedirect(req, res, 'Female profile not found.', 'error', '/admin/invites');
    const rawMessages = String(req.body.messages !== undefined ? req.body.messages : (req.body.message || ''));
    const seen = new Set();
    const messageLines = rawMessages
        .split(/\r?\n/)
        .map(line => line.trim().slice(0, 1000))
        .filter(line => {
            if (!line || seen.has(line)) return false;
            seen.add(line);
            return true;
        });
    if (!messageLines.length) return sendToastRedirect(req, res, 'Please write at least one invite message.', 'error', back);
    if (messageLines.length > 50) return sendToastRedirect(req, res, 'Please add up to 50 invites at a time.', 'error', back);
    const intervalMinutes = Math.min(10080, Math.max(1, parseInt(req.body.intervalMinutes, 10) || CHAT_INVITE_DEFAULT_INTERVAL_MINUTES));
    const maleId = req.body.maleId ? parseInt(req.body.maleId, 10) : null;
    if (maleId) {
        const male = users.find(u => u.id === maleId && u.role === 'user' && u.gender === 'male' && !u.isBlocked);
        if (!male) return sendToastRedirect(req, res, 'Selected male user was not found.', 'error', back);
    }
    const active = req.body.active === '1' || req.body.active === 'on' || req.body.active === 'true';
    const now = Date.now();
    const added = messageLines.map(message => {
        const invite = {
            id: chatInviteIdCounter++,
            femaleId,
            maleId: maleId || null,
            message,
            autoMessage: false,
            intervalMinutes,
            active,
            createdBy: req.session.userId,
            createdAt: new Date(now),
            updatedAt: new Date(now),
            lastSentAt: null,
            nextRunAt: new Date(now),
            sentCount: 0
        };
        chatInvites.push(invite);
        return invite;
    });
    saveChatInvitesNow();
    if (active && !female.invitesPaused) processDueChatInvites();
    const noun = added.length === 1 ? 'invite' : 'invites';
    return sendToastRedirect(req, res, added.length + ' ' + noun + ' added for ' + female.name + '.', 'success', back + '#invite-' + added[0].id);
});

app.post('/admin/invites/:id/edit', requireAdmin, (req, res) => {
    const invite = chatInvites.find(inv => inv.id === parseInt(req.params.id, 10));
    if (!invite) return sendToastRedirect(req, res, 'Invite not found.', 'error', '/admin/invites');
    const message = String(req.body.message || '').trim().slice(0, 1000);
    if (!message) return sendToastRedirect(req, res, 'Invite message cannot be empty.', 'error', '/admin/invites?femaleId=' + invite.femaleId);
    const wasActive = invite.active !== false;
    const active = req.body.active === '1' || req.body.active === 'on' || req.body.active === 'true';
    const maleId = req.body.maleId ? parseInt(req.body.maleId, 10) : null;
    if (maleId) {
        const male = users.find(u => u.id === maleId && u.role === 'user' && u.gender === 'male' && !u.isBlocked);
        if (!male) return sendToastRedirect(req, res, 'Selected male user was not found.', 'error', '/admin/invites?femaleId=' + invite.femaleId);
    }
    const messageChanged = message !== String(invite.message || '');
    invite.message = message;
    invite.autoMessage = invite.autoMessage === true && !messageChanged;
    invite.intervalMinutes = Math.min(10080, Math.max(1, parseInt(req.body.intervalMinutes, 10) || CHAT_INVITE_DEFAULT_INTERVAL_MINUTES));
    invite.maleId = maleId || null;
    invite.active = active;
    invite.updatedAt = new Date();
    if (active && !wasActive) invite.nextRunAt = new Date();
    saveChatInvitesNow();
    return sendToastRedirect(req, res, 'Invite updated.', 'success', '/admin/invites?femaleId=' + invite.femaleId + '#invite-' + invite.id);
});

app.post('/admin/invites/:id/delete', requireAdmin, (req, res) => {
    const id = parseInt(req.params.id, 10);
    const idx = chatInvites.findIndex(inv => inv.id === id);
    let femaleId = '';
    if (idx > -1) {
        femaleId = chatInvites[idx].femaleId;
        chatInvites.splice(idx, 1);
        saveChatInvitesNow();
    }
    return sendToastRedirect(req, res, 'Invite removed.', 'success', '/admin/invites' + (femaleId ? '?femaleId=' + femaleId : ''));
});

app.post('/admin/invites/:id/send-now', requireAdmin, (req, res) => {
    const invite = chatInvites.find(inv => inv.id === parseInt(req.params.id, 10));
    if (!invite) return sendToastRedirect(req, res, 'Invite not found.', 'error', '/admin/invites');
    const result = deliverChatInvite(invite);
    saveChatInvitesNow();
    const back = '/admin/invites?femaleId=' + invite.femaleId + '#invite-' + invite.id;
    if (result.delivered > 0) return sendToastRedirect(req, res, 'Invite sent to ' + result.delivered + ' male user' + (result.delivered === 1 ? '' : 's') + '.', 'success', back);
    const reasons = {
        paused: 'Invite sending is paused for this profile.',
        no_targets: 'No eligible male targets found. Assign a male first or choose a specific target.',
        replied: 'This man has already replied and started a conversation, so automatic invites are turned off for him.',
        empty_message: 'Invite message is empty.',
        inactive_female: 'This female profile is inactive.'
    };
    return sendToastRedirect(req, res, reasons[result.reason] || 'Could not send invite right now.', 'error', back);
});

// ADMIN: ASSIGNMENTS - Assign males to females
app.get('/admin/assignments', requireAdmin, (req, res) => {
    const females = users.filter(u => u.gender === 'female' && u.role === 'user');
    const males = users.filter(u => u.gender === 'male' && u.role === 'user');

    // Which gentleman's female-profile panel should stay open after a reload/redirect?
    const selectedMaleId = parseInt(req.query.maleId);
    const selectedMale = males.find(m => m.id === selectedMaleId) || males[0] || null;

    const svgPerson = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="3.5"></circle><path d="M4.5 20c.6-3.5 3.3-5.5 7.5-5.5s6.9 2 7.5 5.5"></path></svg>';
    const svgSearch = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8"></circle><path d="m16 16 5 5"></path></svg>';

    // New (image-2 style): pick a gentleman and switch several female profiles on/off for him.
    const malePanels = males.map(m => {
        const rows = females.map(f => {
            const assignment = adminAssignments.find(a => a.femaleId === f.id && a.maleId === m.id);
            const on = !!assignment && isAssignmentActive(assignment);
            const searchText = `${f.name} ${f.displayId || f.id} ${f.age} ${f.email || ''}`.toLowerCase().replace(/"/g, '&quot;');
            return `
                <form method="POST" action="/admin/assignments/toggle" class="assign-toggle-row js-switch-form${on ? '' : ' is-off'}" data-female-id="${f.id}" data-male-id="${m.id}" data-assign-row data-search="${searchText}" data-on-toast="${f.name} assigned to ${m.name}" data-off-toast="${f.name} turned off for ${m.name}">
                    <input type="hidden" name="femaleId" value="${f.id}">
                    <input type="hidden" name="maleId" value="${m.id}">
                    <input type="hidden" name="enabled" value="${on ? '0' : '1'}">
                    <div class="avatar-placeholder">
                        ${mainPhoto(f) ? `<img src="${photoSrc(f)}" alt="${f.name}" onerror="this.style.display='none';">` : svgPerson}
                    </div>
                    <div class="assign-toggle-info">
                        <strong>${f.name}, ${f.age}</strong>
                        <span>ID ${f.displayId || f.id}${f.email ? ' &middot; ' + f.email : ''}</span>
                        ${isProfileActive(f) ? '' : '<span class="match-row-badge">Profile off</span>'}
                    </div>
                    <button type="submit" class="switch${on ? ' is-on' : ''}" role="switch" aria-checked="${on ? 'true' : 'false'}" aria-label="${on ? 'Turn off' : 'Turn on'} ${f.name} for ${m.name}" title="${on ? 'On' : 'Off'} &mdash; ${f.name} for ${m.name}">
                        <span class="switch-track"></span>
                    </button>
                </form>
            `;
        }).join('');
        const offCount = females.filter(f => {
            const a = adminAssignments.find(x => x.femaleId === f.id && x.maleId === m.id);
            return !a || !isAssignmentActive(a);
        }).length;
        const isSel = selectedMale && selectedMale.id === m.id;
        return `
            <div class="assign-male-panel" data-male-panel="${m.id}"${isSel ? '' : ' hidden'}>
                <div class="assign-panel-head">
                    <div class="admin-card-person">
                        <div class="avatar-placeholder">
                            ${mainPhoto(m) ? `<img src="${photoSrc(m)}" alt="${m.name}" onerror="this.style.display='none';">` : svgPerson}
                        </div>
                        <div>
                            <strong>${m.name}, ${m.age}</strong>
                            <span class="assign-option-meta">ID ${m.displayId || m.id}${m.location ? ' &middot; ' + m.location : ''}</span>
                        </div>
                    </div>
                    <form method="POST" action="/admin/users/${m.id}/toggle-active" class="js-switch-form profile-switch-form" data-profile-id="${m.id}" data-on-toast="${m.name}'s profile turned on" data-off-toast="${m.name}'s profile turned off">
                        <input type="hidden" name="enabled" value="${isProfileActive(m) ? '0' : '1'}">
                        <input type="hidden" name="redirect" value="/admin/assignments?maleId=${m.id}">
                        <span class="profile-state-label" data-profile-state-for="${m.id}" data-on-label="Profile ON" data-off-label="Profile OFF">Profile ${isProfileActive(m) ? 'ON' : 'OFF'}</span>
                        <button type="submit" class="switch${isProfileActive(m) ? ' is-on' : ''}" role="switch" aria-checked="${isProfileActive(m) ? 'true' : 'false'}" aria-label="Turn ${m.name}'s profile ${isProfileActive(m) ? 'off' : 'on'}" title="Turn ${m.name}'s profile ${isProfileActive(m) ? 'off' : 'on'}">
                            <span class="switch-track"></span>
                        </button>
                    </form>
                </div>
                <div data-switch-panel>
                    <div class="assign-search">
                        ${svgSearch}
                        <input type="search" placeholder="Search ID or name" aria-label="Search female profiles" data-assign-search autocomplete="off">
                    </div>
                    <div class="assign-toggle-list" data-assign-list>
                        ${rows || '<p class="assign-empty">No female users found.</p>'}
                    </div>
                    <p class="assign-empty" data-assign-no-results hidden>No female profiles match that search.</p>
                    <p class="assign-toggle-foot"><span data-switch-off-count>${offCount}</span> girls off</p>
                </div>
            </div>
        `;
    }).join('');

    const femaleList = females.map(f => {
        // Include switched-off assignments so admin can see their state at a glance.
        const assignedEntries = adminAssignments
            .filter(a => a.femaleId === f.id)
            .map(a => {
                const male = users.find(u => u.id === a.maleId);
                return male ? { male, active: isAssignmentActive(a) } : null;
            })
            .filter(Boolean);
        const assignedMales = assignedEntries.map(x => x.male);
        const femaleSearchText = [
            f.name, f.displayId || f.id, f.age, f.email || '', f.location || '',
            ...assignedMales.flatMap(m => [m.name, m.displayId || m.id, m.email || '', m.location || ''])
        ].join(' ').toLowerCase();

        return `
            <div class="admin-card" data-assign-female-card data-search="${escapeHtmlBasic(femaleSearchText)}">
                <div class="admin-card-head">
                    <div class="admin-card-person">
                        <div class="avatar-placeholder">
                            ${mainPhoto(f) ? `<img src="${photoSrc(f)}" alt="${f.name}" onerror="this.style.display='none';">` : svgPerson}
                        </div>
                        <div>
                            <h4>${f.name}, ${f.age}</h4>
                            <p>${f.email} &bull; ${f.location}</p>
                        </div>
                    </div>
                    <form method="POST" action="/admin/users/${f.id}/toggle-active" class="js-switch-form profile-switch-form" data-profile-id="${f.id}" data-on-toast="${f.name}'s profile turned on" data-off-toast="${f.name}'s profile turned off">
                        <input type="hidden" name="enabled" value="${isProfileActive(f) ? '0' : '1'}">
                        <input type="hidden" name="redirect" value="/admin/assignments">
                        <span class="profile-state-label" data-profile-state-for="${f.id}" data-on-label="Profile ON" data-off-label="Profile OFF">Profile ${isProfileActive(f) ? 'ON' : 'OFF'}</span>
                        <button type="submit" class="switch${isProfileActive(f) ? ' is-on' : ''}" role="switch" aria-checked="${isProfileActive(f) ? 'true' : 'false'}" aria-label="Turn ${f.name}'s profile ${isProfileActive(f) ? 'off' : 'on'}" title="Turn ${f.name}'s profile ${isProfileActive(f) ? 'off' : 'on'}">
                            <span class="switch-track"></span>
                        </button>
                    </form>
                </div>

                <div style="margin-bottom: 18px;">
                    <p class="admin-section-label">Assigned Gentlemen (${assignedEntries.length})</p>
                    ${assignedEntries.length === 0 ? '<p class="assign-empty">No assignments yet</p>' : `
                        <div class="assign-chips">
                            ${assignedEntries.map(({ male: m, active }) => `
                                <span class="assign-chip${active ? '' : ' is-off'}">
                                    ${m.name}${active ? '' : ' <em>(off)</em>'}
                                    <form method="POST" action="/admin/assignments/remove">
                                        <input type="hidden" name="femaleId" value="${f.id}">
                                        <input type="hidden" name="maleId" value="${m.id}">
                                        <button type="submit" aria-label="Remove ${m.name}">
                                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
                                        </button>
                                    </form>
                                </span>
                            `).join('')}
                        </div>
                    `}
                </div>

                ${(() => {
                    const available = males.filter(m => !assignedMales.find(am => am.id === m.id));
                    if (available.length === 0) {
                        return '<p class="assign-empty">All gentlemen are already assigned to her.</p>';
                    }
                    return `
                <form method="POST" action="/admin/assignments/add" class="assign-form assign-multi">
                    <input type="hidden" name="femaleId" value="${f.id}">
                    <div class="assign-picker">
                        <div class="assign-picker-head">
                            <p class="admin-section-label">Assign gentlemen (select one or more)</p>
                            <button type="button" class="btn btn-outline btn-xs" data-select-all>Select all</button>
                        </div>
                        <div class="assign-options">
                            ${available.map(m => `
                                <label class="assign-option">
                                    <input type="checkbox" name="maleIds" value="${m.id}">
                                    <span>
                                        <strong>${m.name}, ${m.age}</strong>
                                        <span class="assign-option-meta"> &bull; ${m.location}</span>
                                    </span>
                                </label>
                            `).join('')}
                        </div>
                    </div>
                    <button type="submit" class="btn btn-success btn-sm">Assign selected</button>
                </form>
                    `;
                })()}
            </div>
        `;
    }).join('');

    const maleTabsHtml = males.map(m => {
        const isSel = selectedMale && selectedMale.id === m.id;
        const searchText = `${m.name} ${m.displayId || m.id} ${m.age} ${m.location || ''} ${m.email || ''}`.toLowerCase();
        return `<button type="button" class="assign-male-tab${isSel ? ' active' : ''}" data-male-tab="${m.id}" data-search="${escapeHtmlBasic(searchText)}" role="tab" aria-selected="${isSel ? 'true' : 'false'}">${m.name}, ${m.age}</button>`;
    }).join('');
    
    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#1b1f3a">
    <title>Manage Assignments - Admin</title>
    <style>${globalStyles}</style>
</head>
<body>
    ${renderAdminNav('assignments')}

    <div class="container admin-shell" style="max-width: 900px;">
        <div class="admin-head">
            <h2 class="admin-title">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6M22 11h-6"/></svg>
                Manage Assignments
            </h2>
            <p class="admin-subtitle">Assign male users to female users, or pick a gentleman and switch several female profiles on/off for him. Females only see assigned males who message them first. Use the profile switches to turn any female or male profile on or off.</p>
        </div>

        <div class="assign-global-search-card" role="search">
            <div class="assign-search">
                ${svgSearch}
                <input type="search" id="assignGlobalSearch" placeholder="Search profiles by name, ID, email or location..." aria-label="Search assignment profiles" data-assign-global-search autocomplete="off">
            </div>
            <p class="assign-global-search-meta" data-assign-global-meta>Showing all ${males.length + females.length} profiles</p>
            <p class="assign-global-search-no-results" data-assign-global-no-results hidden>No profiles match that search.</p>
        </div>

        ${males.length === 0 || females.length === 0 ? '' : `
        <div class="admin-card assign-by-male" id="assign-by-male">
            <div class="assign-by-male-head">
                <h3>Assign female profiles to a gentleman</h3>
                <p>Pick a gentleman, then use the switches to turn several female profiles on or off for him. On = assigned to him and visible in her dashboard.</p>
            </div>
            <div class="assign-male-tabs" role="tablist" aria-label="Choose a gentleman">
                ${maleTabsHtml}
            </div>
            <p class="assign-empty" data-male-no-results hidden>No gentlemen match that search.</p>
            ${malePanels}
        </div>
        `}

        <h3 class="admin-section-label" style="margin: 8px 0 14px;">Manage by female profile (assign several gentlemen)</h3>
        ${females.length === 0 ? '<div class="admin-card"><p class="assign-empty">No female users found.</p></div>' : femaleList}
    </div>
    ${renderSwitchScript()}
    <script>
        document.querySelectorAll('[data-select-all]').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var form = btn.closest('form');
                if (!form) return;
                var boxes = Array.prototype.slice.call(form.querySelectorAll('input[name="maleIds"]'));
                var allChecked = boxes.length > 0 && boxes.every(function (b) { return b.checked; });
                boxes.forEach(function (b) { b.checked = !allChecked; });
                btn.textContent = allChecked ? 'Select all' : 'Clear all';
            });
        });
        document.querySelectorAll('form.assign-multi').forEach(function (form) {
            form.addEventListener('submit', function (e) {
                if (!form.querySelector('input[name="maleIds"]:checked')) {
                    e.preventDefault();
                    if (window.fymToast) window.fymToast('Please select at least one gentleman to assign.', 'error');
                }
            });
        });
        (function () {
            var tabs = Array.prototype.slice.call(document.querySelectorAll('[data-male-tab]'));
            var panels = Array.prototype.slice.call(document.querySelectorAll('[data-male-panel]'));
            var globalInput = document.querySelector('[data-assign-global-search]');
            var femaleCards = Array.prototype.slice.call(document.querySelectorAll('[data-assign-female-card]'));
            var globalMeta = document.querySelector('[data-assign-global-meta]');
            var globalNo = document.querySelector('[data-assign-global-no-results]');
            var maleNo = document.querySelector('[data-male-no-results]');
            function activate(id) {
                tabs.forEach(function (t) {
                    var on = t.getAttribute('data-male-tab') === id;
                    t.classList.toggle('active', on);
                    t.setAttribute('aria-selected', on ? 'true' : 'false');
                });
                panels.forEach(function (p) {
                    p.hidden = p.getAttribute('data-male-panel') !== id;
                });
            }
            tabs.forEach(function (t) {
                t.addEventListener('click', function () { activate(t.getAttribute('data-male-tab')); });
            });
            function applyGlobalFilter() {
                var q = globalInput ? globalInput.value.trim().toLowerCase() : '';
                var matchedTabs = 0;
                var matchedCards = 0;
                tabs.forEach(function (t) {
                    var match = !q || (t.getAttribute('data-search') || '').indexOf(q) !== -1;
                    t.hidden = !match;
                    if (match) matchedTabs++;
                });
                femaleCards.forEach(function (card) {
                    var match = !q || (card.getAttribute('data-search') || '').indexOf(q) !== -1;
                    card.hidden = !match;
                    if (match) matchedCards++;
                });
                var visibleTabs = tabs.filter(function (t) { return !t.hidden; });
                if (q) {
                    if (visibleTabs.length) {
                        var activeVisible = tabs.filter(function (t) { return t.classList.contains('active') && !t.hidden; })[0] || visibleTabs[0];
                        activate(activeVisible.getAttribute('data-male-tab'));
                    } else {
                        panels.forEach(function (p) { p.hidden = true; });
                    }
                } else if (tabs.length) {
                    var current = tabs.filter(function (t) { return t.classList.contains('active'); })[0] || tabs[0];
                    activate(current.getAttribute('data-male-tab'));
                }
                var total = matchedTabs + matchedCards;
                if (globalNo) globalNo.hidden = !(q && total === 0);
                if (globalMeta) {
                    if (!q) {
                        globalMeta.textContent = 'Showing all ' + (tabs.length + femaleCards.length) + ' profiles';
                    } else {
                        globalMeta.textContent = total + ' profile' + (total === 1 ? '' : 's') + ' found (' + matchedTabs + ' ' + (matchedTabs === 1 ? 'gentleman' : 'gentlemen') + ', ' + matchedCards + ' female' + (matchedCards === 1 ? '' : 's') + ')';
                    }
                }
                if (maleNo) maleNo.hidden = !(q && matchedTabs === 0 && matchedCards > 0);
            }
            if (globalInput) globalInput.addEventListener('input', applyGlobalFilter);
            document.querySelectorAll('[data-assign-search]').forEach(function (input) {
                var panel = input.closest('[data-male-panel]');
                if (!panel) return;
                var rows = Array.prototype.slice.call(panel.querySelectorAll('[data-assign-row]'));
                var empty = panel.querySelector('[data-assign-no-results]');
                input.addEventListener('input', function () {
                    var q = input.value.trim().toLowerCase();
                    var shown = 0;
                    rows.forEach(function (row) {
                        var match = !q || (row.getAttribute('data-search') || '').indexOf(q) !== -1;
                        row.hidden = !match;
                        if (match) shown++;
                    });
                    if (empty) empty.hidden = shown !== 0;
                });
            });
        })();
    </script>
</body>
</html>
    `);
});

app.post('/admin/assignments/add', requireAdmin, (req, res) => {
    const femaleId = parseInt(req.body.femaleId);
    const female = users.find(u => u.id === femaleId && u.gender === 'female' && u.role === 'user');
    if (!female) return res.redirect('/admin/assignments');

    // Accept either a single maleId (old form) or multiple maleIds (multi-select).
    let rawIds = req.body.maleIds !== undefined ? req.body.maleIds : req.body.maleId;
    if (!Array.isArray(rawIds)) rawIds = rawIds !== undefined ? [rawIds] : [];
    const maleIds = [...new Set(rawIds.map(id => parseInt(id)).filter(id => Number.isFinite(id)))];

    const newlyAssigned = [];
    for (const maleId of maleIds) {
        const male = users.find(u => u.id === maleId && u.gender === 'male' && u.role === 'user');
        if (!male) continue;
        const existing = adminAssignments.find(a => a.femaleId === femaleId && a.maleId === maleId);
        if (existing) {
            // Re-adding a switched-off match turns it back on and notifies her.
            if (!isAssignmentActive(existing)) {
                existing.active = true;
                existing.assignedAt = new Date();
                existing.assignedBy = req.session.userId;
                newlyAssigned.push(male);
            }
            continue;
        }
        adminAssignments.push({
            femaleId,
            maleId,
            active: true,
            assignedAt: new Date(),
            assignedBy: req.session.userId
        });
        newlyAssigned.push(male);
    }

    // One aggregated notification when several gentlemen are assigned at once.
    if (newlyAssigned.length === 1) {
        createNotification(femaleId, 'assignment', `A new match has been assigned to you: ${newlyAssigned[0].name}! Wait for his message.`, { maleId: newlyAssigned[0].id });
    } else if (newlyAssigned.length > 1) {
        createNotification(femaleId, 'assignment', `New matches have been assigned to you: ${newlyAssigned.map(m => m.name).join(', ')}! Wait for their messages.`, { maleIds: newlyAssigned.map(m => m.id) });
    }

    res.redirect('/admin/assignments');
});

app.post('/admin/assignments/remove', requireAdmin, (req, res) => {
    const { femaleId, maleId } = req.body;
    const idx = adminAssignments.findIndex(a => a.femaleId === parseInt(femaleId) && a.maleId === parseInt(maleId));
    if (idx > -1) adminAssignments.splice(idx, 1);
    res.redirect('/admin/assignments');
});

// ADMIN: turn a female profile on/off for a specific gentleman (image-2 style switch).
// On creates/reactivates the assignment (and notifies her once); off disables it.
app.post('/admin/assignments/toggle', requireAdmin, (req, res) => {
    const femaleId = parseInt(req.body.femaleId);
    const maleId = parseInt(req.body.maleId);
    const female = users.find(u => u.id === femaleId && u.gender === 'female' && u.role === 'user');
    const male = users.find(u => u.id === maleId && u.gender === 'male' && u.role === 'user');
    if (!female || !male) {
        if (wantsJsonResponse(req)) return res.status(400).json({ ok: false, error: 'Invalid user' });
        return res.redirect('/admin/assignments');
    }

    let assignment = adminAssignments.find(a => a.femaleId === femaleId && a.maleId === maleId);
    const raw = req.body.enabled;
    const enabled = raw === undefined
        ? !(assignment && isAssignmentActive(assignment))
        : (raw === '1' || raw === 'on' || raw === 'true');

    let becameActive = false;
    if (enabled) {
        if (!assignment) {
            assignment = {
                femaleId,
                maleId,
                active: true,
                assignedAt: new Date(),
                assignedBy: req.session.userId
            };
            adminAssignments.push(assignment);
            becameActive = true;
        } else if (!isAssignmentActive(assignment)) {
            assignment.active = true;
            assignment.assignedAt = new Date();
            assignment.assignedBy = req.session.userId;
            becameActive = true;
        }
    } else if (assignment) {
        assignment.active = false;
    }

    if (becameActive) {
        createNotification(femaleId, 'assignment', `A new match has been assigned to you: ${male.name}! Wait for his message.`, { maleId });
    }
    scheduleSaveUsers();

    if (wantsJsonResponse(req)) return res.json({ ok: true, active: enabled });
    res.redirect('/admin/assignments?maleId=' + maleId + '#assign-by-male');
});

// Admin: View female album
app.get('/admin/album/:femaleId', requireAdmin, (req, res) => {
    const femaleId = parseInt(req.params.femaleId);
    const female = users.find(u => u.id === femaleId);

    if (!female || female.gender !== 'female') {
        return res.redirect('/admin/users');
    }

    const albumPhotos = albums.filter(a => a.femaleId === femaleId);
    const deviceUploadOn = isChatDeviceUploadAllowed(female);
    const femaleNameSafe = escapeHtmlBasic(female.name);

    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#1b1f3a">
    <title>Manage Album - ${female.name}</title>
    <style>${globalStyles}</style>
</head>
<body>
    ${renderAdminNav('users')}

    <div class="container admin-shell" style="max-width: 900px;">
        <div class="admin-head">
            <h2 class="admin-title">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>
                Manage Album: ${female.name} (${female.displayId})
            </h2>
            <p class="admin-subtitle">Private album for ${female.name}. Only you can upload photos here — she selects them to send in chat. Device uploads are off unless you turn them on below.</p>
        </div>

        <div class="card profile-visibility-card" id="device-upload-permission">
            <div class="profile-visibility-info">
                <h2>Upload from device: <span data-profile-state-for="upload-${femaleId}" data-on-label="ON" data-off-label="OFF">${deviceUploadOn ? 'ON' : 'OFF'}</span></h2>
                <p>When off, ${femaleNameSafe} can only send photos from her private album. Turn on to show the “Upload Photo from Device” button in her chat.</p>
            </div>
            <form method="POST" action="/admin/album/${femaleId}/toggle-upload" class="js-switch-form" data-profile-id="upload-${femaleId}" data-on-toast="Device uploads turned on for ${femaleNameSafe}" data-off-toast="Device uploads turned off for ${femaleNameSafe}">
                <input type="hidden" name="enabled" value="${deviceUploadOn ? '0' : '1'}">
                <button type="submit" class="switch${deviceUploadOn ? ' is-on' : ''}" role="switch" aria-checked="${deviceUploadOn ? 'true' : 'false'}" aria-label="Turn device photo uploads ${deviceUploadOn ? 'off' : 'on'} for ${femaleNameSafe}" title="Turn device photo uploads ${deviceUploadOn ? 'off' : 'on'} for ${femaleNameSafe}">
                    <span class="switch-track"></span>
                </button>
            </form>
        </div>

        <div class="admin-card">
            <h3 class="detail-title">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
                Upload Photos to Private Album
            </h3>
            <form method="POST" action="/admin/album/${femaleId}/upload" enctype="multipart/form-data">
                <div class="photo-drop">
                    <input type="file" name="photos" accept="image/*" multiple id="albumInput" style="display: none;">
                    <label for="albumInput" class="photo-drop-label">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>
                        Select Photos
                    </label>
                    <p class="photo-drop-hint">Select multiple photos</p>
                    <div class="photo-preview-grid" id="preview"></div>
                </div>
                <button type="submit" class="btn btn-primary btn-block auth-submit">Upload to Album</button>
            </form>
        </div>

        <h3 class="detail-title" style="margin-top: 8px;">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>
            Private Album (${albumPhotos.length} photo${albumPhotos.length === 1 ? '' : 's'})
        </h3>
        ${albumPhotos.length === 0 ? '<p class="assign-empty">No photos yet.</p>' : `
            <div class="photo-gallery">
                ${albumPhotos.map(photo => `
                    <div class="photo-item">
                        <img src="/uploads/${photo.photoFile}" alt="Album photo" onerror="this.style.display='none'; this.nextElementSibling.style.display='grid';">
                        <div class="photo-item-fallback" style="display:none;"><svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg></div>
                        <form method="POST" action="/admin/album/${photo.id}/delete">
                            <button type="submit" class="remove-btn" aria-label="Delete photo">
                                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
                            </button>
                        </form>
                    </div>
                `).join('')}
            </div>
        `}
    </div>

    <script>
        document.getElementById('albumInput').onchange = function() {
            const preview = document.getElementById('preview');
            preview.innerHTML = '';
            for (let file of this.files) {
                const reader = new FileReader();
                reader.onload = function(e) {
                    const wrap = document.createElement('div');
                    const img = document.createElement('img');
                    img.src = e.target.result;
                    img.alt = 'Preview';
                    wrap.appendChild(img);
                    preview.appendChild(wrap);
                };
                reader.readAsDataURL(file);
            }
        };
    </script>
    ${renderSwitchScript()}
</body>
</html>
    `);
});

// Admin: Upload photos to female's private album
app.post('/admin/album/:femaleId/upload', requireAdmin, upload.array('photos', 20), (req, res) => {
    const femaleId = parseInt(req.params.femaleId);
    const female = users.find(u => u.id === femaleId);
    
    if (!female || female.gender !== 'female') {
        return res.redirect('/admin/users');
    }
    
    if (!req.files || req.files.length === 0) {
        return sendToastRedirect(req, res, 'Please select photo files to upload.', 'error', '/admin/album/' + femaleId);
    }

    // Private album is photos only — drop audio/video/other files.
    const validFiles = req.files.filter(file => {
        if (isAllowedUploadedPhoto(file)) return true;
        try { fs.unlinkSync(file.path); } catch (e) {}
        return false;
    });
    if (validFiles.length === 0) {
        return sendToastRedirect(req, res, 'Only photos can be added to the private album. Audio and video are not allowed.', 'error', '/admin/album/' + femaleId);
    }
    
    validFiles.forEach(file => {
        albums.push({
            id: albumIdCounter++,
            femaleId,
            photoFile: file.filename,
            uploadedBy: req.session.userId,
            uploadedAt: new Date()
        });
    });
    saveAlbumsNow();
    const skippedCount = req.files.length - validFiles.length;
    const skippedNote = skippedCount > 0 ? ` (${skippedCount} non-photo file${skippedCount === 1 ? '' : 's'} skipped)` : '';
    return sendToastRedirect(req, res, `${validFiles.length} photo${validFiles.length === 1 ? '' : 's'} added to ${female.name}'s private album!${skippedNote}`, 'success', '/admin/album/' + femaleId);
});

// Admin: turn device photo uploads on/off for one female user
app.post('/admin/album/:femaleId/toggle-upload', requireAdmin, (req, res) => {
    const femaleId = parseInt(req.params.femaleId);
    const female = users.find(u => u.id === femaleId && u.gender === 'female' && u.role === 'user');
    if (!female) {
        if (wantsJsonResponse(req)) return res.status(404).json({ ok: false, error: 'User not found' });
        return res.redirect('/admin/users');
    }
    const raw = req.body.enabled;
    let enabled;
    if (raw === undefined) enabled = !isChatDeviceUploadAllowed(female);
    else enabled = raw === '1' || raw === 'on' || raw === 'true';
    female.canUploadChatPhotos = enabled;
    scheduleSaveUsers();
    if (wantsJsonResponse(req)) return res.json({ ok: true, active: enabled });
    res.redirect(safeLocalRedirect(req.body.redirect, '/admin/album/' + femaleId + '#device-upload-permission'));
});

// Admin: Delete album photo
app.post('/admin/album/:albumId/delete', requireAdmin, (req, res) => {
    const albumId = parseInt(req.params.albumId);
    const albumItem = albums.find(a => a.id === albumId);
    
    if (albumItem) {
        const female = users.find(u => u.id === albumItem.femaleId);
        if (female && Array.isArray(female.photos)) {
            female.photos = female.photos.filter(file => file !== albumItem.photoFile);
        }
        const albumIndex = albums.findIndex(a => a.id === albumId);
        if (albumIndex > -1) albums.splice(albumIndex, 1);
        saveAlbumsNow();
        scheduleSaveUsers();
        return res.redirect('/admin/album/' + albumItem.femaleId);
    }

    res.redirect('/admin/users');
});

// Admin: Add profile photos for admin dashboard
app.post('/admin/photos', requireAdmin, upload.array('photos', 5), (req, res) => {
    const adminUser = users.find(u => u.role === 'admin' && u.id === req.session.userId) || users.find(u => u.role === 'admin');
    if (!adminUser) return res.status(403).send('Unauthorized');

    if (!req.files || req.files.length === 0) {
        return sendToastRedirect(req, res, 'Please choose at least one photo to upload.', 'error', '/admin');
    }

    if (!Array.isArray(adminUser.photos)) adminUser.photos = [];

    const validFiles = req.files.filter(file => {
        if (isAllowedUploadedPhoto(file)) return true;
        try { fs.unlinkSync(file.path); } catch (e) {}
        return false;
    });

    if (validFiles.length === 0) {
        return sendToastRedirect(req, res, 'Only photos are allowed. Audio and video files are rejected.', 'error', '/admin');
    }

    validFiles.forEach(file => {
        if (!adminUser.photos.includes(file.filename) && adminUser.photos.length < CONFIG.MAX_PROFILE_PHOTOS) {
            adminUser.photos.push(file.filename);
        }
    });

    if (!adminUser.photo && adminUser.photos.length > 0) {
        adminUser.photo = adminUser.photos[0];
    }

    saveUsersNow();
    return sendToastRedirect(req, res, 'Your admin profile photos have been updated.', 'success', '/admin');
});

// Admin: Delete profile photo from admin dashboard
app.post('/admin/photos/delete', requireAdmin, (req, res) => {
    const adminUser = users.find(u => u.role === 'admin' && u.id === req.session.userId) || users.find(u => u.role === 'admin');
    if (!adminUser) return res.status(403).send('Unauthorized');

    const photoToDelete = req.body.photo;
    if (!Array.isArray(adminUser.photos)) adminUser.photos = [];

    const idx = adminUser.photos.indexOf(photoToDelete);
    if (idx > -1) {
        adminUser.photos.splice(idx, 1);
        if (adminUser.photo === photoToDelete) {
            adminUser.photo = adminUser.photos.length > 0 ? adminUser.photos[0] : null;
        }
        saveUsersNow();
    }

    return sendToastRedirect(req, res, 'Photo removed successfully.', 'success', '/admin');
});

// ADMIN: USERS
app.get('/admin/users', requireAdmin, (req, res) => {
    const { gender, verified, search, promoter } = req.query;
    
    let filteredUsers = users.filter(u => u.role === 'user');
    
    if (gender) filteredUsers = filteredUsers.filter(u => u.gender === gender);
    if (verified === 'true') filteredUsers = filteredUsers.filter(u => u.isVerified);
    if (verified === 'false') filteredUsers = filteredUsers.filter(u => !u.isVerified);
    if (promoter === '__direct__' || promoter === 'direct') {
        filteredUsers = filteredUsers.filter(u => !u.referred_by_name);
    } else if (promoter) {
        filteredUsers = filteredUsers.filter(u => String(u.referred_by_name || '') === String(promoter));
    }
    if (search) {
        const term = search.toLowerCase();
        filteredUsers = filteredUsers.filter(u => 
            u.name.toLowerCase().includes(term) ||
            u.email.toLowerCase().includes(term) ||
            u.location.toLowerCase().includes(term)
        );
    }
    const promoterNames = Array.from(new Set(
        referralLinks.map(l => l.promoter_name).concat(users.map(u => u.referred_by_name)).filter(Boolean)
    )).sort();

    const userRows = filteredUsers.map(u => {
        const trialStatus = getTrialStatus(u);
        const assignedCount = adminAssignments.filter(a => 
            u.gender === 'female' ? a.femaleId === u.id : a.maleId === u.id
        ).length;
        
        return `
            <tr>
                <td>
                    <div class="table-user">
                        <div class="avatar-placeholder">
                            ${mainPhoto(u) ? `<img src="${photoSrc(u)}" alt="${u.name}" onerror="this.style.display='none';">` : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="3.5"></circle><path d="M4.5 20c.6-3.5 3.3-5.5 7.5-5.5s6.9 2 7.5 5.5"></path></svg>`}
                        </div>
                        <div>
                            <div class="table-user-name">${u.name} ${u.isVerified ? '<span class="status-chip is-verified" style="margin-left:4px;"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.2 4.2L19 7"/></svg></span>' : ''}</div>
                            <div class="table-user-sub">${u.email}</div>
                        </div>
                    </div>
                </td>
                <td>
                    <span class="status-chip ${u.gender === 'female' ? 'is-info' : 'is-neutral'}" style="${u.gender === 'female' ? 'background: var(--md-secondary-container); color: var(--md-secondary);' : ''}text-transform: uppercase;">${u.gender}</span>
                </td>
                <td>${escapeHtmlBasic(u.referred_by_name || 'Direct / Organic')}</td>
                <td>${u.age}</td>
                <td>${u.location}</td>
                <td>
                    ${u.gender === 'male' ? `
                        <div>
                            <div style="font-weight: 700; color: ${u.coins > 0 ? 'var(--md-success)' : 'var(--md-danger)'};">${u.coins} coins</div>
                            <div class="table-user-sub">${u.isTrialActive ? 'Trial active' : (trialStatus.canChat ? 'Active' : 'Expired')}</div>
                        </div>
                    ` : `<div class="table-user-sub">${assignedCount} assigned</div>`}
                </td>
                <td>
                    <span class="status-chip ${u.isBlocked ? 'is-blocked' : 'is-approved'}">
                        ${u.isBlocked ? 'Blocked' : 'Active'}
                    </span>
                </td>
                <td>
                    <div class="admin-actions">
                        <a href="/admin/users/${u.id}/view" class="btn btn-xs btn-outline">View</a>
                        <a href="/admin/users/${u.id}/edit" class="btn btn-xs btn-primary">Edit</a>
                        ${u.gender === 'female' ? `
                            <a href="/admin/album/${u.id}" class="btn btn-xs btn-info">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>
                                Album
                            </a>
                        ` : ''}
                        <form action="/admin/users/${u.id}/toggle-block" method="POST">
                            <button type="submit" class="btn btn-xs ${u.isBlocked ? 'btn-success' : 'btn-danger'}">
                                ${u.isBlocked ? 'Unblock' : 'Block'}
                            </button>
                        </form>
                        <form action="/admin/users/${u.id}/toggle-active" method="POST" class="admin-profile-toggle js-switch-form" data-profile-id="${u.id}" data-on-toast="${u.name}'s profile turned on" data-off-toast="${u.name}'s profile turned off">
                            <input type="hidden" name="enabled" value="${isProfileActive(u) ? '0' : '1'}">
                            <input type="hidden" name="redirect" value="${req.originalUrl}">
                            <span class="profile-state-label" data-profile-state-for="${u.id}" data-on-label="Profile ON" data-off-label="Profile OFF">Profile ${isProfileActive(u) ? 'ON' : 'OFF'}</span>
                            <button type="submit" class="switch${isProfileActive(u) ? ' is-on' : ''}" role="switch" aria-checked="${isProfileActive(u) ? 'true' : 'false'}" aria-label="Turn ${u.name}'s profile ${isProfileActive(u) ? 'off' : 'on'}" title="Turn ${u.name}'s profile ${isProfileActive(u) ? 'off' : 'on'}">
                                <span class="switch-track"></span>
                            </button>
                        </form>
                    </div>
                </td>
            </tr>
        `;
    }).join('');
    
    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#1b1f3a">
    <title>Manage Users - Admin</title>
    <style>${globalStyles}</style>
</head>
<body>
    ${renderAdminNav('users')}

    <div class="container admin-shell">
        <div class="admin-head">
            <h2 class="admin-title">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3.2"/><path d="M2.5 20c.6-3.4 3.2-5.2 6.5-5.2s5.9 1.8 6.5 5.2"/><path d="M17 11a3 3 0 1 0-1.5-5.6"/><path d="M18.5 20c-.3-2-1-3.6-2-4.7 2.9.2 5 2 5.5 4.7z"/></svg>
                All Users
            </h2>
            <p class="admin-subtitle">${filteredUsers.length} user${filteredUsers.length === 1 ? '' : 's'} matching your filters.</p>
        </div>

        <div class="admin-card">
            <form method="GET" action="/admin/users" class="filter-form">
                <div class="form-group">
                    <label>Gender</label>
                    <select name="gender">
                        <option value="">All</option>
                        <option value="female" ${gender === 'female' ? 'selected' : ''}>Female</option>
                        <option value="male" ${gender === 'male' ? 'selected' : ''}>Male</option>
                    </select>
                </div>
                <div class="form-group">
                    <label>Verified</label>
                    <select name="verified">
                        <option value="">All</option>
                        <option value="true" ${verified === 'true' ? 'selected' : ''}>Verified</option>
                        <option value="false" ${verified === 'false' ? 'selected' : ''}>Unverified</option>
                    </select>
                </div>
                <div class="form-group">
                    <label>Promoter</label>
                    <select name="promoter">
                        <option value="">All</option>
                        <option value="__direct__" ${(promoter === '__direct__' || promoter === 'direct') ? 'selected' : ''}>Direct / Organic</option>
                        ${promoterNames.map(name => `<option value="${escapeHtmlAttribute(name)}"${promoter === name ? ' selected' : ''}>${escapeHtmlBasic(name)}</option>`).join('')}
                    </select>
                </div>
                <div class="form-group">
                    <label>Search</label>
                    <input type="text" name="search" placeholder="Name, email, location..." value="${escapeHtmlAttribute(search || '')}">
                </div>
                <div class="filter-actions">
                    <button type="submit" class="btn btn-primary btn-sm">Filter</button>
                    <a href="/admin/users" class="btn btn-outline btn-sm">Clear</a>
                </div>
            </form>
        </div>

        <div class="table-wrap">
            <table class="data-table">
                <thead>
                    <tr>
                        <th>User</th>
                        <th>Gender</th>
                        <th>Referred By</th>
                        <th>Age</th>
                        <th>Location</th>
                        <th>Account</th>
                        <th>Status</th>
                        <th>Actions</th>
                    </tr>
                </thead>
                <tbody>
                    ${userRows || '<tr class="empty-row"><td colspan="8">No users found</td></tr>'}
                </tbody>
            </table>
        </div>
    </div>
    ${renderSwitchScript()}
</body>
</html>
    `);
});

// ADMIN: VIEW USER
app.get('/admin/users/:id/view', requireAdmin, (req, res) => {
    const user = users.find(u => u.id === parseInt(req.params.id));
    if (!user) return res.redirect('/admin/users');
    
    const userMessages = messages.filter(m => m.from === user.id || m.to === user.id);
    const chatPartners = new Set();
    userMessages.forEach(m => {
        if (m.from === user.id) chatPartners.add(m.to);
        if (m.to === user.id) chatPartners.add(m.from);
    });
    
    const svgLock = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';
    const svgVerified = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';
    const svgUser = '<svg viewBox="0 0 24 24" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>';
    const svgImage = '<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>';

    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#232849">
    <title>${user.name} - Admin</title>
    <style>${globalStyles}</style>
</head>
<body>
    ${renderAdminNav('users')}

    <div class="container admin-shell">
        <div class="admin-card">
            <div class="admin-user-head">
                <div class="profile-avatar">
                    ${mainPhoto(user) ? `<img src="${photoSrc(user)}" alt="${user.name}" onerror="this.style.display='none'; this.nextElementSibling.style.display='grid';">` : ''}
                    <div style="${mainPhoto(user) ? 'display:none;' : ''}width:100%;height:100%;place-items:center;">${svgUser}</div>
                </div>
                <div>
                    <h2 class="admin-title" style="margin-bottom:6px;">${user.name} ${user.isVerified ? `<span class="status-chip is-verified">${svgVerified} Verified</span>` : ''}</h2>
                    <p class="admin-subtitle">${user.email}</p>
                </div>
            </div>

            <div class="auth-info-box is-info" style="margin-bottom:24px;">
                <span class="standalone-icon">${svgLock}</span>
                <div>
                    <h4 class="detail-title" style="margin-bottom:8px;">Login Credentials</h4>
                    <p style="margin-bottom:4px;"><strong>Email:</strong> ${user.email}</p>
                    <p><strong>Password:</strong> ${user.showPassword || '(encrypted)'}</p>
                </div>
            </div>

            <div class="fact-grid" style="margin-bottom:24px;">
                <div class="fact">
                    <span class="fact-label">User ID</span>
                    <span class="fact-value" style="color:var(--md-primary);">#${user.displayId || user.id}</span>
                </div>
                <div class="fact">
                    <span class="fact-label">Gender</span>
                    <span class="fact-value" style="text-transform:capitalize;">${user.gender}</span>
                </div>
                <div class="fact">
                    <span class="fact-label">Age</span>
                    <span class="fact-value">${user.age}</span>
                </div>
                <div class="fact">
                    <span class="fact-label">Location</span>
                    <span class="fact-value">${user.location}</span>
                </div>
                <div class="fact">
                    <span class="fact-label">Coins</span>
                    <span class="fact-value" style="color:${user.coins > 0 ? 'var(--md-success)' : 'var(--md-danger)'};">${user.coins}</span>
                </div>
                <div class="fact">
                    <span class="fact-label">Messages</span>
                    <span class="fact-value">${userMessages.length}</span>
                </div>
            </div>

            ${user.photos.length > 0 ? `
                <div style="margin-bottom:24px;">
                    <h4 class="admin-section-label">Photos (${user.photos.length})</h4>
                    <div class="photo-gallery">
                        ${user.photos.map(photo => `
                            <div class="photo-item">
                                <img src="${photoSrcValue(photo)}" alt="Photo" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';">
                                <div class="photo-item-fallback" style="display:none;">${svgImage}</div>
                            </div>
                        `).join('')}
                    </div>
                </div>
            ` : ''}

            <div class="admin-btn-row">
                <a href="/admin/users/${user.id}/edit" class="btn btn-primary">Edit Profile</a>
                ${user.gender === 'female' ? `
                    <a href="/admin/album/${user.id}" class="btn btn-info">Manage Private Album</a>
                    <form action="/admin/album/${user.id}/toggle-upload" method="POST" class="js-switch-form admin-profile-toggle" data-profile-id="upload-${user.id}" data-on-toast="Device uploads turned on for ${user.name}" data-off-toast="Device uploads turned off for ${user.name}">
                        <input type="hidden" name="enabled" value="${isChatDeviceUploadAllowed(user) ? '0' : '1'}">
                        <input type="hidden" name="redirect" value="/admin/users/${user.id}/view">
                        <span class="profile-state-label" data-profile-state-for="upload-${user.id}" data-on-label="Device upload ON" data-off-label="Device upload OFF">Device upload ${isChatDeviceUploadAllowed(user) ? 'ON' : 'OFF'}</span>
                        <button type="submit" class="switch${isChatDeviceUploadAllowed(user) ? ' is-on' : ''}" role="switch" aria-checked="${isChatDeviceUploadAllowed(user) ? 'true' : 'false'}" aria-label="Turn device photo uploads ${isChatDeviceUploadAllowed(user) ? 'off' : 'on'} for ${user.name}" title="Turn device photo uploads ${isChatDeviceUploadAllowed(user) ? 'off' : 'on'} for ${user.name}">
                            <span class="switch-track"></span>
                        </button>
                    </form>
                ` : ''}
                <form action="/admin/users/${user.id}/toggle-active" method="POST" class="admin-profile-toggle js-switch-form" data-profile-id="${user.id}" data-on-toast="${user.name}'s profile turned on" data-off-toast="${user.name}'s profile turned off">
                    <input type="hidden" name="enabled" value="${isProfileActive(user) ? '0' : '1'}">
                    <input type="hidden" name="redirect" value="/admin/users/${user.id}/view">
                    <span class="profile-state-label" data-profile-state-for="${user.id}" data-on-label="Profile ON" data-off-label="Profile OFF">Profile ${isProfileActive(user) ? 'ON' : 'OFF'}</span>
                    <button type="submit" class="switch${isProfileActive(user) ? ' is-on' : ''}" role="switch" aria-checked="${isProfileActive(user) ? 'true' : 'false'}" aria-label="Turn ${user.name}'s profile ${isProfileActive(user) ? 'off' : 'on'}" title="Turn ${user.name}'s profile ${isProfileActive(user) ? 'off' : 'on'}">
                        <span class="switch-track"></span>
                    </button>
                </form>
                <form action="/admin/users/${user.id}/toggle-verify" method="POST">
                    <button type="submit" class="btn ${user.isVerified ? 'btn-warning' : 'btn-success'}">
                        ${user.isVerified ? 'Remove Verification' : 'Verify User'}
                    </button>
                </form>
                <form action="/admin/users/${user.id}/delete" method="POST" onsubmit="return confirm('DELETE this user permanently?');">
                    <button type="submit" class="btn btn-danger">Delete Account</button>
                </form>
            </div>
        </div>
    </div>
    ${renderSwitchScript()}
</body>
</html>
    `);
});

// ADMIN: EDIT USER
app.get('/admin/users/:id/edit', requireAdmin, (req, res) => {
    const user = users.find(u => u.id === parseInt(req.params.id));
    if (!user) return res.redirect('/admin/users');
    
    const svgPencil = '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';

    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#232849">
    <title>Edit ${user.name} - Admin</title>
    <style>${globalStyles}</style>
</head>
<body>
    ${renderAdminNav('users')}

    <div class="container admin-shell">
        <div class="admin-card">
            <div class="admin-head">
                <h2 class="admin-title">${svgPencil} Edit ${user.name}</h2>
                <p class="admin-subtitle">Update this member's profile and account details.</p>
            </div>

            <form method="POST" action="/admin/users/${user.id}/edit">
                <div class="grid grid-2">
                    <div class="form-group">
                        <label>Name</label>
                        <input type="text" name="name" value="${user.name}" required>
                    </div>
                    <div class="form-group">
                        <label>Email</label>
                        <input type="email" name="email" value="${user.email}" required>
                    </div>
                    <div class="form-group">
                        <label>Password (leave empty to keep)</label>
                        <input type="text" name="password" placeholder="New password">
                    </div>
                    <div class="form-group">
                        <label>Age</label>
                        <input type="number" name="age" value="${user.age}" required>
                    </div>
                    <div class="form-group">
                        <label>Coins</label>
                        <input type="number" name="coins" value="${user.coins}" required>
                    </div>
                    <div class="form-group">
                        <label>Trial Days</label>
                        <input type="number" name="trialDays" value="${user.trialDays}" required>
                    </div>
                </div>

                <div class="form-group">
                    <label>Location</label>
                    <input type="text" name="location" value="${user.location}" required>
                </div>

                <div class="form-group">
                    <label>Country</label>
                    <input type="text" name="country" value="${user.country || ''}" required>
                </div>

                <div class="form-group">
                    <label>Bio</label>
                    <textarea name="bio" rows="4">${user.bio || ''}</textarea>
                </div>

                <div class="admin-btn-row" style="margin-top:20px;">
                    <button type="submit" class="btn btn-primary">Save Changes</button>
                    <a href="/admin/users" class="btn btn-outline">Cancel</a>
                </div>
            </form>
        </div>
    </div>
</body>
</html>
    `);
});

app.post('/admin/users/:id/edit', requireAdmin, async (req, res) => {
    const user = users.find(u => u.id === parseInt(req.params.id));
    if (!user) return res.redirect('/admin/users');

    // Normalize the email so it matches what the member types on the login form,
    // and prevent an admin from assigning an email that belongs to someone else.
    const newEmail = normalizeEmail(req.body.email);
    if (!newEmail) {
        return sendToastRedirect(req, res, 'Please enter a valid email address.', 'error', '/admin/users/' + user.id + '/edit');
    }
    if (users.find(u => u.id !== user.id && normalizeEmail(u.email) === newEmail)) {
        return sendToastRedirect(req, res, 'That email address is already in use by another user.', 'error', '/admin/users/' + user.id + '/edit');
    }
    
    user.name = req.body.name;
    user.email = newEmail;
    user.age = parseInt(req.body.age);
    user.coins = parseInt(req.body.coins);
    user.trialDays = parseInt(req.body.trialDays);
    user.location = req.body.location;
    user.country = req.body.country;
    user.bio = req.body.bio;
    
    const newPassword = normalizePassword(req.body.password);
    if (newPassword) {
        user.password = await bcrypt.hash(newPassword, 10);
        user.showPassword = newPassword;
    }
    
    res.redirect('/admin/users');
});

app.post('/admin/users/:id/toggle-block', requireAdmin, (req, res) => {
    const user = users.find(u => u.id === parseInt(req.params.id));
    if (user) user.isBlocked = !user.isBlocked;
    res.redirect('/admin/users');
});

app.post('/admin/users/:id/toggle-verify', requireAdmin, (req, res) => {
    const user = users.find(u => u.id === parseInt(req.params.id));
    if (user) user.isVerified = !user.isVerified;
    res.redirect('/admin/users');
});

// ADMIN: turn a female or male profile on/off (global visibility switch)
app.post('/admin/users/:id/toggle-active', requireAdmin, (req, res) => {
    const user = users.find(u => u.id === parseInt(req.params.id) && u.role === 'user');
    if (!user) {
        if (wantsJsonResponse(req)) return res.status(404).json({ ok: false, error: 'User not found' });
        return res.redirect(safeLocalRedirect(req.body.redirect, '/admin/users'));
    }
    const raw = req.body.enabled;
    let enabled;
    if (raw === undefined) enabled = !isProfileActive(user);
    else enabled = raw === '1' || raw === 'on' || raw === 'true';
    user.profileActive = enabled;
    scheduleSaveUsers();
    if (wantsJsonResponse(req)) return res.json({ ok: true, active: enabled });
    res.redirect(safeLocalRedirect(req.body.redirect, '/admin/assignments'));
});

app.post('/admin/users/:id/delete', requireAdmin, (req, res) => {
    const index = users.findIndex(u => u.id === parseInt(req.params.id));
    if (index > -1) users.splice(index, 1);
    res.redirect('/admin/users');
});

// ADMIN: TRANSACTIONS
app.get('/admin/transactions', requireAdmin, (req, res) => {
    const pendingGiftCards = transactions.filter(t => t.status === 'pending');
    const pendingBank = bankTransfers.filter(t => t.status === 'pending');

    const svgCheckCircle = '<svg viewBox="0 0 24 24" width="56" height="56" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="M22 4 12 14.01l-3-3"/></svg>';
    const svgCheck = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';
    const svgX = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';
    const svgCard = '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/></svg>';
    const svgBank = '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9.5 12 4l9 5.5"/><path d="M5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 20h18"/></svg>';
    const imgLink = 'color:var(--md-primary);margin-right:10px;font-weight:600;';

    const pendingGiftRows = pendingGiftCards.map(t => `
        <tr>
            <td>
                <div class="table-user">
                    <span class="table-user-name">${t.userEmail}</span>
                    <span class="table-user-sub">User ID: ${t.userId}</span>
                </div>
            </td>
            <td>${t.cardType}</td>
            <td>
                <span class="table-user-name">$${t.price || MIN_PURCHASE_USD}</span>
                <span class="table-user-sub">${(t.coinsRequested || 0).toLocaleString()} coins</span>
            </td>
            <td>
                <a href="/uploads/${t.frontImage}" target="_blank" style="${imgLink}">Front</a>
                <a href="/uploads/${t.backImage}" target="_blank" style="${imgLink}">Back</a>
            </td>
            <td>${new Date(t.createdAt).toLocaleDateString()}</td>
            <td>
                <div class="admin-actions">
                    <form action="/admin/transactions/${t.id}/approve" method="POST">
                        <button type="submit" class="btn btn-xs btn-success">${svgCheck} Approve</button>
                    </form>
                    <form action="/admin/transactions/${t.id}/reject" method="POST">
                        <button type="submit" class="btn btn-xs btn-danger">${svgX} Reject</button>
                    </form>
                </div>
            </td>
        </tr>
    `).join('');

    const pendingBankRows = pendingBank.map(b => `
        <tr>
            <td>
                <div class="table-user">
                    <span class="table-user-name">${b.userEmail || ''}</span>
                    <span class="table-user-sub">User ID: ${b.userId}</span>
                </div>
            </td>
            <td>${b.senderName || '—'}</td>
            <td>
                <span class="table-user-name">$${b.amount || MIN_PURCHASE_USD}</span>
                <span class="table-user-sub">${(b.coinsAmount || 0).toLocaleString()} coins</span>
            </td>
            <td><a href="/uploads/${b.receiptImage}" target="_blank" style="${imgLink}">View Receipt</a></td>
            <td>${new Date(b.createdAt).toLocaleDateString()}</td>
            <td>
                <div class="admin-actions">
                    <form action="/admin/bank-transfers/${b.id}/approve" method="POST">
                        <button type="submit" class="btn btn-xs btn-success">${svgCheck} Approve</button>
                    </form>
                    <form action="/admin/bank-transfers/${b.id}/reject" method="POST">
                        <button type="submit" class="btn btn-xs btn-danger">${svgX} Reject</button>
                    </form>
                </div>
            </td>
        </tr>
    `).join('');

    // Payment history: every processed (approved / rejected) gift card, bank
    // transfer and crypto payment, newest first.
    const processedGift = transactions
        .filter(t => t.status !== 'pending')
        .map(t => ({
            key: 'tx-' + t.id,
            userId: t.userId,
            userEmail: t.userEmail,
            methodLabel: t.cardType || (t.method === 'crypto' ? 'Crypto (NOWPayments)' : 'Gift Card'),
            price: t.price || MIN_PURCHASE_USD,
            coins: t.coinsRequested || 0,
            proofHtml: (t.frontImage || t.backImage)
                ? `${t.frontImage ? `<a href="/uploads/${t.frontImage}" target="_blank" style="${imgLink}">Front</a>` : ''}${t.backImage ? `<a href="/uploads/${t.backImage}" target="_blank" style="${imgLink}">Back</a>` : ''}`
                : (t.method === 'crypto' ? '<span class="table-user-sub">Automatic</span>' : '—'),
            createdAt: t.createdAt,
            status: t.status
        }));

    const processedBank = bankTransfers
        .filter(t => t.status !== 'pending')
        .map(b => ({
            key: 'bank-' + b.id,
            userId: b.userId,
            userEmail: b.userEmail,
            methodLabel: 'US Bank Transfer (ACH / Wire)',
            price: b.amount || MIN_PURCHASE_USD,
            coins: b.coinsAmount || 0,
            proofHtml: `<a href="/uploads/${b.receiptImage}" target="_blank" style="${imgLink}">Receipt</a>`,
            createdAt: b.createdAt,
            status: b.status
        }));

    const processed = [...processedGift, ...processedBank]
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    const historyRows = processed.map(t => `
        <tr>
            <td>
                <div class="table-user">
                    <span class="table-user-name">${t.userEmail}</span>
                    <span class="table-user-sub">User ID: ${t.userId}</span>
                </div>
            </td>
            <td>${t.methodLabel}</td>
            <td>
                <span class="table-user-name">$${t.price}</span>
                <span class="table-user-sub">${t.coins.toLocaleString()} coins</span>
            </td>
            <td>${t.proofHtml}</td>
            <td>${new Date(t.createdAt).toLocaleDateString()}</td>
            <td><span class="status-chip ${t.status === 'approved' ? 'is-approved' : 'is-rejected'}">${t.status === 'approved' ? 'Approved' : 'Rejected'}</span></td>
        </tr>
    `).join('');

    const historySection = `
        <div class="admin-head" style="margin-top:34px;">
            <h2 class="admin-title">${svgCard} Payment History</h2>
            <p class="admin-subtitle">${processed.length} processed payment${processed.length !== 1 ? 's' : ''} (approved or rejected).</p>
        </div>
        <div class="admin-card">
            ${processed.length === 0 ? `
                <div class="empty-state">
                    <span class="auth-success-icon">${svgCheckCircle}</span>
                    <h2>No Processed Payments Yet</h2>
                    <p>Approved and rejected payments will appear here with the amount, date and proof images.</p>
                </div>
            ` : `
            <div class="table-wrap">
                <table class="data-table">
                    <thead>
                        <tr>
                            <th>User</th>
                            <th>Method</th>
                            <th>Amount</th>
                            <th>Proof / Images</th>
                            <th>Date</th>
                            <th>Status</th>
                        </tr>
                    </thead>
                    <tbody>${historyRows}</tbody>
                </table>
            </div>
            `}
        </div>
    `;

    const giftCardSection = pendingGiftCards.length === 0 ? `
        <div class="admin-card">
            <div class="empty-state">
                <span class="auth-success-icon">${svgCheckCircle}</span>
                <h2>No Pending Gift Card Verifications</h2>
                <p>All caught up! Every gift card verification has been processed.</p>
            </div>
        </div>
    ` : `
        <div class="admin-card">
            <div class="table-wrap">
                <table class="data-table">
                    <thead>
                        <tr>
                            <th>User</th>
                            <th>Card Type</th>
                            <th>Amount</th>
                            <th>Images</th>
                            <th>Date</th>
                            <th>Actions</th>
                        </tr>
                    </thead>
                    <tbody>${pendingGiftRows}</tbody>
                </table>
            </div>
        </div>
    `;

    const bankSection = pendingBank.length === 0 ? `
        <div class="admin-card">
            <div class="empty-state">
                <span class="auth-success-icon">${svgBank}</span>
                <h2>No Pending Bank Transfers</h2>
                <p>ACH / Wire transfer proofs awaiting review will appear here.</p>
            </div>
        </div>
    ` : `
        <div class="admin-card">
            <div class="table-wrap">
                <table class="data-table">
                    <thead>
                        <tr>
                            <th>User</th>
                            <th>Sender / Reference</th>
                            <th>Amount</th>
                            <th>Receipt</th>
                            <th>Date</th>
                            <th>Actions</th>
                        </tr>
                    </thead>
                    <tbody>${pendingBankRows}</tbody>
                </table>
            </div>
        </div>
    `;

    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#232849">
    <title>Payments - Admin</title>
    <style>${globalStyles}</style>
</head>
<body>
    ${renderAdminNav('transactions')}

    <div class="container admin-shell">
        <div class="admin-head">
            <h2 class="admin-title">${svgCard} Payments &amp; Verifications</h2>
            <p class="admin-subtitle">${pendingGiftCards.length + pendingBank.length} payment${pendingGiftCards.length + pendingBank.length !== 1 ? 's' : ''} awaiting review (${pendingGiftCards.length} gift card${pendingGiftCards.length !== 1 ? 's' : ''}, ${pendingBank.length} bank transfer${pendingBank.length !== 1 ? 's' : ''}).</p>
        </div>

        <div class="admin-head" style="margin-bottom:18px;">
            <h2 class="admin-title" style="font-size:22px;">${svgCard} Pending Gift Card Verifications</h2>
        </div>
        ${giftCardSection}

        <div class="admin-head" style="margin-top:34px;margin-bottom:18px;">
            <h2 class="admin-title" style="font-size:22px;">${svgBank} Pending Bank Transfers (ACH / Wire)</h2>
        </div>
        ${bankSection}

        ${historySection}
    </div>
</body>
</html>
    `);
});

app.post('/admin/transactions/:id/approve', requireAdmin, (req, res) => {
    const tx = transactions.find(t => t.id === parseInt(req.params.id));
    if (tx && tx.status === 'pending') {
        tx.status = 'approved';
        const user = users.find(u => u.id === tx.userId);
        if (user) {
            const addedCoins = tx.coinsRequested || tx.amount || 0;
            user.coins += addedCoins;
            user.isTrialActive = false;
            createNotification(user.id, 'payment', `Your payment was approved! ${addedCoins.toLocaleString()} coins have been added to your account.`);
        }
        saveUsersNow();
    }
    res.redirect('/admin/transactions');
});

app.post('/admin/transactions/:id/reject', requireAdmin, (req, res) => {
    const tx = transactions.find(t => t.id === parseInt(req.params.id));
    if (tx) {
        tx.status = 'rejected';
        const user = users.find(u => u.id === tx.userId);
        if (user) {
            createNotification(user.id, 'payment', 'Your payment was rejected. Please contact support for assistance.');
        }
        saveUsersNow();
    }
    res.redirect('/admin/transactions');
});

// ADMIN: BANK TRANSFERS (ACH / Wire) APPROVAL
app.post('/admin/bank-transfers/:id/approve', requireAdmin, (req, res) => {
    const transfer = bankTransfers.find(t => t.id === parseInt(req.params.id));
    if (transfer && transfer.status === 'pending') {
        transfer.status = 'approved';
        transfer.reviewedAt = new Date();
        const user = users.find(u => u.id === transfer.userId);
        if (user) {
            const addedCoins = Number(transfer.coinsAmount) || 0;
            user.coins += addedCoins;
            user.isTrialActive = false;
            createNotification(user.id, 'payment', `Your bank transfer was approved! ${addedCoins.toLocaleString()} coins have been added to your account.`);
        }
        saveUsersNow();
        savePaymentsNow();
    }
    res.redirect('/admin/transactions');
});

app.post('/admin/bank-transfers/:id/reject', requireAdmin, (req, res) => {
    const transfer = bankTransfers.find(t => t.id === parseInt(req.params.id));
    if (transfer) {
        transfer.status = 'rejected';
        transfer.reviewedAt = new Date();
        const user = users.find(u => u.id === transfer.userId);
        if (user) {
            createNotification(user.id, 'payment', 'Your bank transfer was rejected. Please contact support for assistance.');
        }
        savePaymentsNow();
    }
    res.redirect('/admin/transactions');
});

// ADMIN: CENSORSHIP ALERTS
app.get('/admin/censorship', requireAdmin, (req, res) => {
    const pendingAlerts = censorshipLogs.filter(c => c.status === 'pending_review');
    
    const svgAlert = '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';
    const svgCheck = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';
    const svgShield = '<svg viewBox="0 0 24 24" width="56" height="56" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/></svg>';
    const svgArrow = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin:0 6px;"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>';

    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#232849">
    <title>Censorship Alerts - Admin</title>
    <style>${globalStyles}</style>
</head>
<body>
    ${renderAdminNav('censorship')}

    <div class="container admin-shell">
        <div class="admin-head">
            <h2 class="admin-title">${svgAlert} Censorship Alerts</h2>
            <p class="admin-subtitle">${pendingAlerts.length} message${pendingAlerts.length !== 1 ? 's' : ''} flagged for review.</p>
        </div>

        ${pendingAlerts.length === 0 ? `
        <div class="admin-card">
            <div class="empty-state">
                <span class="auth-success-icon">${svgShield}</span>
                <h2>No Pending Alerts</h2>
                <p>Nothing has been flagged by the content filter.</p>
            </div>
        </div>` : `
            <div style="display:flex;flex-direction:column;gap:18px;">
                ${pendingAlerts.map(alert => `
                    <div class="admin-card" style="border-left:4px solid var(--md-secondary);">
                        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:16px;flex-wrap:wrap;margin-bottom:16px;">
                            <div>
                                <h4 class="detail-title" style="margin-bottom:4px;">${alert.fromUserName}${svgArrow}${alert.toUserName || 'Unknown'}</h4>
                                <p class="admin-subtitle" style="margin:0;">${new Date(alert.timestamp).toLocaleString()}</p>
                            </div>
                            <form action="/admin/censorship/${alert.id}/resolve" method="POST">
                                <button type="submit" class="btn btn-xs btn-success">${svgCheck} Mark Reviewed</button>
                            </form>
                        </div>

                        <div class="fact" style="margin-bottom:12px;">
                            <span class="fact-label">Original</span>
                            <p style="font-family:monospace;background:var(--md-warning-container);padding:12px;border-radius:var(--md-radius-md);word-break:break-all;margin:0;">${alert.originalText}</p>
                        </div>

                        <div class="fact">
                            <span class="fact-label">Censored</span>
                            <p style="font-family:monospace;background:var(--md-success-container);padding:12px;border-radius:var(--md-radius-md);word-break:break-all;margin:0;">${alert.censoredText}</p>
                        </div>
                    </div>
                `).join('')}
            </div>
        `}
    </div>
</body>
</html>
    `);
});

app.post('/admin/censorship/:id/resolve', requireAdmin, (req, res) => {
    const alert = censorshipLogs.find(c => c.id === parseInt(req.params.id));
    if (alert) alert.status = 'reviewed';
    res.redirect('/admin/censorship');
});

// ==========================================
// REPORT SYSTEM
// ==========================================

// Submit report
app.post('/report/:userId', requireAuth, (req, res) => {
    const reporter = users.find(u => u.id === req.session.userId);
    const reportedId = parseInt(req.params.userId);
    const reported = users.find(u => u.id === reportedId);
    const { reason, details } = req.body;
    
    if (!reported) {
        return sendToastRedirect(req, res, 'User not found.', 'error', '/dashboard');
    }
    
    const report = {
        id: reports.length + 1,
        reporterId: reporter.id,
        reporterName: reporter.name,
        reporterEmail: reporter.email,
        reportedId: reportedId,
        reportedName: reported.name,
        reportedEmail: reported.email,
        reason: reason,
        details: details || '',
        status: 'pending',
        createdAt: new Date(),
        reviewedBy: null,
        reviewedAt: null,
        action: null
    };
    
    reports.push(report);
    
    // Notify admin
    createNotification(1, 'report', `New report: ${reporter.name} reported ${reported.name}`, { reportId: report.id });
    
    return sendToastRedirect(req, res, 'Report submitted. Thank you for helping keep our community safe.', 'success', '/dashboard');
});

// Admin view reports
app.get('/admin/reports', requireAdmin, (req, res) => {
    const { status } = req.query;
    
    let filteredReports = reports;
    if (status) {
        filteredReports = reports.filter(r => r.status === status);
    }
    
    const svgFlag = '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/></svg>';

    const statusChip = (s) => s === 'pending' ? 'is-pending' : s === 'resolved' ? 'is-success' : 'is-danger';

    const reportRows = filteredReports.sort((a, b) => b.createdAt - a.createdAt).map(r => `
        <tr>
            <td>
                <div class="table-user">
                    <span class="table-user-name">#${r.id}</span>
                    <span class="table-user-sub">${new Date(r.createdAt).toLocaleDateString()}</span>
                </div>
            </td>
            <td>
                <div class="table-user">
                    <span class="table-user-name">${r.reporterName}</span>
                    <span class="table-user-sub">${r.reporterEmail}</span>
                </div>
            </td>
            <td>
                <div class="table-user">
                    <span class="table-user-name">${r.reportedName}</span>
                    <span class="table-user-sub">${r.reportedEmail}</span>
                </div>
            </td>
            <td>
                <span class="status-chip" style="background:${getReportReasonColor(r.reason)};color:#fff;">${r.reason}</span>
            </td>
            <td><span class="status-chip ${statusChip(r.status)}" style="text-transform:capitalize;">${r.status}</span></td>
            <td>
                <a href="/admin/reports/${r.id}" class="btn btn-xs btn-primary">View</a>
            </td>
        </tr>
    `).join('');
    
    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#232849">
    <title>Reports - Admin</title>
    <style>${globalStyles}</style>
</head>
<body>
    ${renderAdminNav('reports')}

    <div class="container admin-shell">
        <div class="admin-head">
            <h2 class="admin-title">${svgFlag} User Reports</h2>
            <p class="admin-subtitle">Review and action member-submitted reports.</p>
        </div>

        <div class="admin-quicknav" style="margin-bottom:20px;">
            <a href="/admin/reports" class="btn btn-xs ${!status ? 'btn-primary' : 'btn-outline'}">All</a>
            <a href="/admin/reports?status=pending" class="btn btn-xs ${status === 'pending' ? 'btn-primary' : 'btn-outline'}">Pending</a>
            <a href="/admin/reports?status=resolved" class="btn btn-xs ${status === 'resolved' ? 'btn-primary' : 'btn-outline'}">Resolved</a>
            <a href="/admin/reports?status=dismissed" class="btn btn-xs ${status === 'dismissed' ? 'btn-primary' : 'btn-outline'}">Dismissed</a>
        </div>

        <div class="admin-card">
            <div class="table-wrap">
                <table class="data-table">
                    <thead>
                        <tr>
                            <th>ID</th>
                            <th>Reporter</th>
                            <th>Reported User</th>
                            <th>Reason</th>
                            <th>Status</th>
                            <th>Actions</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${reportRows || '<tr><td colspan="6" class="empty-row">No reports found</td></tr>'}
                    </tbody>
                </table>
            </div>
        </div>
    </div>
</body>
</html>
    `);
});

function getReportReasonColor(reason) {
    const colors = {
        'Fake Profile': '#f44336',
        'Inappropriate Content': '#ff9800',
        'Harassment': '#9c27b0',
        'Scam': '#d32f2f',
        'Underage': '#e91e63',
        'Other': '#607d8b'
    };
    return colors[reason] || '#607d8b';
}

// View single report
app.get('/admin/reports/:id', requireAdmin, (req, res) => {
    const report = reports.find(r => r.id === parseInt(req.params.id));
    if (!report) return res.redirect('/admin/reports');
    
    const reported = users.find(u => u.id === report.reportedId);
    const reporter = users.find(u => u.id === report.reporterId);
    
    const svgWarn = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';
    const svgBlock = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/></svg>';
    const svgCheck = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';
    const statusChipClass = report.status === 'pending' ? 'is-pending' : report.status === 'resolved' ? 'is-success' : 'is-danger';

    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#232849">
    <title>Report #${report.id} - Admin</title>
    <style>${globalStyles}</style>
</head>
<body>
    ${renderAdminNav('reports')}

    <div class="container admin-shell">
        <div class="admin-card">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap;margin-bottom:24px;">
                <h2 class="admin-title" style="margin:0;">Report #${report.id}</h2>
                <span class="status-chip ${statusChipClass}">${report.status.toUpperCase()}</span>
            </div>

            <div class="fact-grid" style="margin-bottom:20px;">
                <div class="fact">
                    <span class="fact-label">Reporter</span>
                    <span class="fact-value">${report.reporterName}</span>
                    <span class="table-user-sub">${report.reporterEmail}</span>
                    <a href="/admin/users/${report.reporterId}/view" class="btn btn-xs btn-outline" style="margin-top:10px;align-self:flex-start;">View Profile</a>
                </div>
                <div class="fact">
                    <span class="fact-label">Reported User</span>
                    <span class="fact-value">${report.reportedName}</span>
                    <span class="table-user-sub">${report.reportedEmail}</span>
                    <a href="/admin/users/${report.reportedId}/view" class="btn btn-xs btn-outline" style="margin-top:10px;align-self:flex-start;">View Profile</a>
                </div>
            </div>

            <div class="fact" style="margin-bottom:16px;">
                <span class="fact-label">Reason</span>
                <span class="fact-value" style="color:${getReportReasonColor(report.reason)};">${report.reason}</span>
            </div>

            <div class="fact" style="margin-bottom:24px;">
                <span class="fact-label">Details</span>
                <p style="background:var(--md-surface-dim);padding:15px;border-radius:var(--md-radius-md);margin:8px 0 0;line-height:1.6;">${report.details || 'No additional details provided.'}</p>
            </div>

            ${report.status === 'pending' ? `
                <div class="admin-btn-row">
                    <form method="POST" action="/admin/reports/${report.id}/resolve">
                        <button type="submit" name="action" value="warn" class="btn btn-warning">${svgWarn} Warn User</button>
                    </form>
                    <form method="POST" action="/admin/reports/${report.id}/resolve">
                        <button type="submit" name="action" value="block" class="btn btn-danger">${svgBlock} Block User</button>
                    </form>
                    <form method="POST" action="/admin/reports/${report.id}/dismiss">
                        <button type="submit" class="btn btn-outline">${svgCheck} Dismiss</button>
                    </form>
                </div>
            ` : `
                <div class="auth-info-box" style="background:var(--md-success-container);">
                    <div>
                        <p style="color:var(--md-success);margin-bottom:4px;"><strong>Action Taken:</strong> ${report.action || 'None'}</p>
                        <p class="table-user-sub" style="margin:0;">Reviewed on ${new Date(report.reviewedAt).toLocaleString()}</p>
                    </div>
                </div>
            `}
        </div>
    </div>
</body>
</html>
    `);
});

// Resolve report
app.post('/admin/reports/:id/resolve', requireAdmin, (req, res) => {
    const report = reports.find(r => r.id === parseInt(req.params.id));
    if (!report) return res.redirect('/admin/reports');
    
    const action = req.body.action;
    const reported = users.find(u => u.id === report.reportedId);
    
    report.status = 'resolved';
    report.action = action === 'block' ? 'User Blocked' : 'User Warned';
    report.reviewedBy = req.session.userId;
    report.reviewedAt = new Date();
    
    if (action === 'block' && reported) {
        reported.isBlocked = true;
    }
    
    // Notify reporter
    createNotification(report.reporterId, 'report_update', `Your report against ${report.reportedName} has been resolved. Action: ${report.action}`);
    
    res.redirect('/admin/reports');
});

// Dismiss report
app.post('/admin/reports/:id/dismiss', requireAdmin, (req, res) => {
    const report = reports.find(r => r.id === parseInt(req.params.id));
    if (!report) return res.redirect('/admin/reports');
    
    report.status = 'dismissed';
    report.action = 'No action taken';
    report.reviewedBy = req.session.userId;
    report.reviewedAt = new Date();
    
    res.redirect('/admin/reports');
});

// ==========================================
// API ROUTES FOR NOTIFICATIONS & PREFERENCES
// ==========================================

// Get notification preferences
app.get('/api/notifications/preferences', requireAuth, (req, res) => {
    const prefs = getNotificationPrefs(req.session.userId);
    const user = users.find(u => u.id === req.session.userId);
    
    res.json({
        soundEnabled: prefs.soundEnabled,
        autoStop: user.gender === 'male',
        manualStop: user.gender === 'female',
        isPlaying: prefs.isPlaying
    });
});

// Update notification preferences
app.put('/api/notifications/preferences', requireAuth, (req, res) => {
    const { soundEnabled } = req.body;
    const prefs = getNotificationPrefs(req.session.userId);
    
    if (soundEnabled !== undefined) prefs.soundEnabled = soundEnabled;
    
    res.json({ success: true, soundEnabled: prefs.soundEnabled });
});

// Female manually stops sound
app.post('/api/notifications/stop-sound', requireAuth, isFemale, (req, res) => {
    stopNotificationSound(req.session.userId);
    res.json({ success: true, message: 'Sound stopped' });
});

// Trigger sound for testing (internal use)
app.post('/api/notifications/trigger', requireAuth, (req, res) => {
    const result = triggerNotificationSound(req.session.userId);
    res.json(result);
});

// Typing indicator REST endpoints (fallback for non-socket clients)
app.post('/api/typing/start', requireAuth, (req, res) => {
    const { receiverId } = req.body;
    const senderId = req.session.userId;
    
    broadcastTyping(senderId, receiverId, true);
    
    // Auto-clear after 3 seconds
    setTimeout(() => {
        broadcastTyping(senderId, receiverId, false);
    }, 3000);
    
    res.json({ success: true });
});

app.post('/api/typing/stop', requireAuth, (req, res) => {
    const { receiverId } = req.body;
    const senderId = req.session.userId;
    
    broadcastTyping(senderId, receiverId, false);
    res.json({ success: true });
});

// Mark message as read via API
app.post('/api/messages/:id/read', requireAuth, (req, res) => {
    const messageId = parseInt(req.params.id);
    const readerId = req.session.userId;
    
    const message = messages.find(m => m.id === messageId || m.time.getTime() === messageId);
    
    if (!message) {
        return res.status(404).json({ error: 'Message not found' });
    }
    
    if (message.to !== readerId) {
        return res.status(403).json({ error: 'Not authorized' });
    }
    
    message.read = true;
    
    // Broadcast read receipt
    broadcastReadReceipt(messageId, message.from, readerId);
    
    res.json({ success: true, read: true });
});

// ==========================================
// API ROUTES FOR GENDER-BASED FEATURES
// ==========================================

// Male: Get profiles with filters
app.get('/api/profiles', requireAuth, isMale, (req, res) => {
    const { minAge, maxAge, location, interests } = req.query;
    
    let filtered = users.filter(u => 
        u.gender === 'female' && 
        u.role === 'user' && 
        !u.isBlocked &&
        isProfileActive(u)
    );
    
    if (minAge) filtered = filtered.filter(u => u.age >= parseInt(minAge));
    if (maxAge) filtered = filtered.filter(u => u.age <= parseInt(maxAge));
    if (location) filtered = filtered.filter(u => 
        u.location.toLowerCase().includes(location.toLowerCase())
    );
    if (interests) filtered = filtered.filter(u => 
        u.interests && u.interests.toLowerCase().includes(interests.toLowerCase())
    );
    
    res.json(filtered.map(u => ({
        id: u.id,
        name: u.name,
        age: u.age,
        location: u.location,
        country: u.country,
        photo: u.photo,
        isOnline: u.isOnline,
        interests: u.interests,
        occupation: u.occupation,
        bio: u.bio
    })));
});

// Female: Get assigned males (only those who messaged first)
app.get('/api/female/contacts', requireAuth, isFemale, (req, res) => {
    const femaleId = req.session.userId;
    
    // Get assigned males whose match is switched on
    const assigned = adminAssignments.filter(a => a.femaleId === femaleId && isAssignmentActive(a));
    
    // Filter to only those who sent message first
    const availableMales = assigned.map(a => {
        const male = users.find(u => u.id === a.maleId);
        if (!male || !isProfileActive(male)) return null;
        
        // Check if male sent message first
        const maleSentFirst = messages.find(m => m.from === male.id && m.to === femaleId);
        
        // Get unread count
        const unreadCount = messages.filter(m => 
            m.from === male.id && 
            m.to === femaleId && 
            !m.read
        ).length;
        
        // Get last message
        const lastMessage = messages
            .filter(m => (m.from === male.id && m.to === femaleId) || (m.from === femaleId && m.to === male.id))
            .sort((a, b) => b.time - a.time)[0];
        
        return {
            ...male,
            canChat: !!maleSentFirst,
            maleMessagedFirst: !!maleSentFirst,
            unreadCount,
            lastMessage: lastMessage ? {
                text: lastMessage.text,
                time: lastMessage.time,
                isFromMe: lastMessage.from === femaleId
            } : null
        };
    }).filter(Boolean);
    
    res.json(availableMales);
});

// Get unread message count for polling
app.get('/api/messages/unread-count', requireAuth, (req, res) => {
    const partnerId = parseInt(req.query.partnerId);
    const userId = req.session.userId;
    
    const unreadCount = messages.filter(m => 
        m.to === userId && 
        m.from === partnerId && 
        !m.read
    ).length;
    
    res.json({ 
        newMessages: unreadCount,  
        totalUnread: messages.filter(m => m.to === userId && !m.read).length  
    });
});

// Get total unread message count for header badge refresh
app.get('/api/messages/unread-count-total', requireAuth, (req, res) => {
    const count = messages.filter(m => m.to === req.session.userId && !m.read).length;
    res.json({ count });
});

// Get unread notification count so the global sound helper can chime on new notifications
app.get('/api/notifications/unread-count', requireAuth, (req, res) => {
    const count = notifications.filter(n => n.userId === req.session.userId && !n.read).length;
    res.json({ count });
});

// Poll for messages received in an open conversation.
app.get('/api/messages/check-new', requireAuth, (req, res) => {
    const userId = req.session.userId;
    const partnerId = parseInt(req.query.partnerId, 10);
    const sinceTime = req.query.since ? new Date(req.query.since).getTime() : 0;

    if (!Number.isInteger(partnerId) || Number.isNaN(sinceTime)) {
        return res.status(400).json({ hasNewMessages: false, messages: [] });
    }

    const newMessages = messages.filter(message =>
        message.to === userId &&
        message.from === partnerId &&
        new Date(message.time).getTime() > sinceTime
    );

    newMessages.forEach(message => {
        message.read = true;
    });
    if (newMessages.length) saveMessagesNow();

    res.json({
        hasNewMessages: newMessages.length > 0,
        messages: newMessages.map(message => ({
            id: message.id || `${message.from}-${new Date(message.time).getTime()}-${message.type}`,
            from: message.from,
            to: message.to,
            text: message.text,
            type: message.type,
            photoFile: message.photoFile,
            time: message.time,
            censored: message.censored,
            cost: message.cost
        }))
    });
});

// Get online status of a user
app.get('/api/users/:id/online-status', requireAuth, (req, res) => {
    const user = users.find(u => u.id === parseInt(req.params.id));
    if (!user) return res.status(404).json({ error: 'User not found' });
    
    res.json({
        isOnline: user.isOnline,
        lastSeen: user.lastActive
    });
});

// ==========================================
// SOCKET.IO CONNECTION HANDLER
// ==========================================

function connectSocketUser(socket, userId) {
    connectedUsers.set(userId, socket.id);
    socket.userId = userId;

    // Update online status
    const user = users.find(u => u.id === userId);
    if (user) {
        user.isOnline = true;
        user.lastActive = new Date();
    }

    // Broadcast online status to chat partners
    const chatPartners = new Set();
    messages.forEach(m => {
        if (m.from === userId) chatPartners.add(m.to);
        if (m.to === userId) chatPartners.add(m.from);
    });

    chatPartners.forEach(partnerId => {
        emitToUser(partnerId, 'user_online', { userId: userId, isOnline: true });
    });

    console.log(`User ${userId} authenticated on socket ${socket.id}`);
}

io.on('connection', (socket) => {
    console.log('Socket connected:', socket.id);

    // Auto-authenticate from the shared login session so sound events reach the
    // signed-in user without any client-side identity handshake.
    const sessionUserId = socket.request && socket.request.session && socket.request.session.userId;
    if (sessionUserId) {
        connectSocketUser(socket, sessionUserId);
    }

    // Authenticate user (manual fallback; must match the session when present)
    socket.on('authenticate', (userId) => {
        if (sessionUserId && sessionUserId !== userId) return;
        connectSocketUser(socket, userId);
    });
    
    // Handle typing indicator
    socket.on('typing', (data) => {
        const { receiverId, isTyping } = data;
        const senderId = socket.userId;
        
        if (!senderId) return;
        
        // Clear existing timeout
        if (typingUsers.has(senderId)) {
            clearTimeout(typingUsers.get(senderId).timeout);
        }
        
        if (isTyping) {
            // Broadcast typing start
            broadcastTyping(senderId, receiverId, true);
            
            // Auto-stop typing after 3 seconds of inactivity
            const timeout = setTimeout(() => {
                broadcastTyping(senderId, receiverId, false);
                typingUsers.delete(senderId);
            }, 3000);
            
            typingUsers.set(senderId, { partnerId: receiverId, timeout });
        } else {
            // Broadcast typing stop
            broadcastTyping(senderId, receiverId, false);
            typingUsers.delete(senderId);
        }
    });
    
    // Handle message read receipt
    socket.on('message_read', (data) => {
        const { messageId, senderId } = data;
        const readerId = socket.userId;
        
        // Mark message as read in database
        const message = messages.find(m => m.id === messageId || (m.time && m.time.getTime() === new Date(data.messageTime).getTime()));
        if (message && message.to === readerId) {
            message.read = true;
            saveMessagesNow();
            
            // Broadcast to original sender
            broadcastReadReceipt(messageId, senderId, readerId);
        }
    });
    
    // Handle manual sound stop (for females)
    socket.on('stop_sound', () => {
        stopNotificationSound(socket.userId);
    });
    
    // Handle disconnect
    socket.on('disconnect', () => {
        const userId = socket.userId;
        
        if (userId) {
            connectedUsers.delete(userId);
            
            // Clear typing status
            if (typingUsers.has(userId)) {
                clearTimeout(typingUsers.get(userId).timeout);
                const partnerId = typingUsers.get(userId).partnerId;
                broadcastTyping(userId, partnerId, false);
                typingUsers.delete(userId);
            }
            
            // Update offline status
            const user = users.find(u => u.id === userId);
            if (user) {
                user.isOnline = false;
                user.lastActive = new Date();
            }
            
            // Broadcast offline status
            const chatPartners = new Set();
            messages.forEach(m => {
                if (m.from === userId) chatPartners.add(m.to);
                if (m.to === userId) chatPartners.add(m.from);
            });
            
            chatPartners.forEach(partnerId => {
                emitToUser(partnerId, 'user_online', { userId: userId, isOnline: false, lastSeen: new Date() });
            });
        }
        
        console.log('Socket disconnected:', socket.id);
    });
});

// ==========================================
// ADMIN CHAT MONITORING
// ==========================================

// View all chats list
app.get('/admin/chats', requireAdmin, (req, res) => {
    const chatPairs = new Map();

    messages.forEach(m => {
        const pairKey = [Math.min(m.from, m.to), Math.max(m.from, m.to)].join('-');
        if (!chatPairs.has(pairKey)) {
            chatPairs.set(pairKey, {
                user1: users.find(u => u.id === Math.min(m.from, m.to)),
                user2: users.find(u => u.id === Math.max(m.from, m.to)),
                lastMessage: m,
                messageCount: 0
            });
        }

        const pair = chatPairs.get(pairKey);
        pair.messageCount++;
        if (m.time > pair.lastMessage.time) {
            pair.lastMessage = m;
        }
    });

    const sortedChats = Array.from(chatPairs.values())
        .filter(chat => chat.user1 && chat.user2)
        .sort((a, b) => b.lastMessage.time - a.lastMessage.time);

    const svgChat = '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';
    const svgPersonSm = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>';
    const avatarCell = (u, grad) => `
        <div style="display:flex;align-items:center;gap:10px;">
            <div style="width:40px;height:40px;border-radius:50%;background:${grad};display:flex;align-items:center;justify-content:center;color:#fff;overflow:hidden;flex-shrink:0;">
                ${mainPhoto(u) ? `<img src="${photoSrc(u)}" alt="${u.name}" style="width:100%;height:100%;object-fit:cover;border-radius:50%;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex';">` : ''}<span style="display:${mainPhoto(u) ? 'none' : 'flex'};align-items:center;justify-content:center;">${svgPersonSm}</span>
            </div>
            <div class="table-user">
                <span class="table-user-name">${u.name}</span>
                <span class="table-user-sub" style="text-transform:capitalize;">${u.gender}</span>
            </div>
        </div>`;

    const chatRows = sortedChats.map(chat => `
        <tr>
            <td>${avatarCell(chat.user1, 'linear-gradient(135deg, var(--md-secondary), #764ba2)')}</td>
            <td>${avatarCell(chat.user2, 'linear-gradient(135deg, var(--md-primary), var(--md-primary-dark))')}</td>
            <td class="td-center"><span class="status-chip is-info">${chat.messageCount}</span></td>
            <td class="table-user-sub">${new Date(chat.lastMessage.time).toLocaleString()}</td>
            <td><a href="/admin/chats/${chat.user1.id}/${chat.user2.id}" class="btn btn-xs btn-primary">View Chat</a></td>
        </tr>
    `).join('');

    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#232849">
    <title>Chat Monitor - Admin</title>
    <style>${globalStyles}</style>
</head>
<body>
    ${renderAdminNav('chats')}

    <div class="container admin-shell">
        <div class="admin-head">
            <h2 class="admin-title">${svgChat} Chat Monitor</h2>
            <p class="admin-subtitle">${sortedChats.length} active conversation${sortedChats.length !== 1 ? 's' : ''}.</p>
        </div>

        <div class="admin-card">
            <div class="table-wrap">
                <table class="data-table">
                    <thead>
                        <tr>
                            <th>User 1</th>
                            <th>User 2</th>
                            <th class="td-center">Messages</th>
                            <th>Last Activity</th>
                            <th>Actions</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${chatRows || '<tr><td colspan="5" class="empty-row">No chats yet</td></tr>'}
                    </tbody>
                </table>
            </div>
        </div>
    </div>
</body>
</html>
    `);
});

// View specific chat
app.get('/admin/chats/:user1/:user2', requireAdmin, (req, res) => {
    const user1Id = parseInt(req.params.user1);
    const user2Id = parseInt(req.params.user2);

    const user1 = users.find(u => u.id === user1Id);
    const user2 = users.find(u => u.id === user2Id);

    if (!user1 || !user2) return res.redirect('/admin/chats');

    const chatMessages = messages.filter(m =>
        (m.from === user1Id && m.to === user2Id) ||
        (m.from === user2Id && m.to === user1Id)
    ).sort((a, b) => a.time - b.time);

    const svgPersonSm = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>';
    const svgChat = '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';
    const svgArrowSm = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-3px;margin:0 8px;opacity:.6;"><path d="M8 3 4 7l4 4"/><path d="M4 7h16"/><path d="m16 21 4-4-4-4"/><path d="M20 17H4"/></svg>';
    const svgDoubleCheck = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;"><path d="M18 6 7 17l-5-5"/><path d="m22 10-7.5 7.5L13 16"/></svg>';
    const svgWarnSm = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-1px;margin-right:3px;"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';

    const messagesHtml = chatMessages.map(m => {
        const isFromUser1 = m.from === user1Id;
        const sender = isFromUser1 ? user1 : user2;
        const isPhoto = m.type === 'photo';
        const bubbleStyle = isPhoto
            ? 'padding:0;border:0;border-radius:18px;background:transparent;box-shadow:0 3px 12px rgba(35,24,30,.12);overflow:hidden;'
            : `padding:14px 18px;border-radius:var(--md-radius-lg);background:${isFromUser1 ? 'var(--md-surface)' : 'linear-gradient(135deg, var(--md-primary), var(--md-secondary))'};color:${isFromUser1 ? 'var(--md-on-surface)' : '#fff'};box-shadow:var(--md-elev-1);${m.censored ? 'border:2px solid var(--md-warning);' : ''}`;

        return `
            <div style="margin-bottom:20px;display:flex;${isFromUser1 ? 'justify-content:flex-start' : 'justify-content:flex-end'};">
                <div style="max-width:86%;display:flex;flex-direction:column;align-items:${isFromUser1 ? 'flex-start' : 'flex-end'};gap:4px;min-width:0;">
                    <div style="display:flex;align-items:center;gap:8px;margin-bottom:5px;${isFromUser1 ? '' : 'flex-direction:row-reverse;'}">
                        <div style="width:30px;height:30px;border-radius:50%;overflow:hidden;display:flex;align-items:center;justify-content:center;color:#fff;background:linear-gradient(135deg, ${isFromUser1 ? 'var(--md-secondary), #764ba2' : 'var(--md-primary), var(--md-primary-dark)'});">
                            ${mainPhoto(sender) ? `<img src="${photoSrc(sender)}" alt="${sender.name}" style="width:100%;height:100%;object-fit:cover;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex';">` : ''}<span style="display:${mainPhoto(sender) ? 'none' : 'flex'};">${svgPersonSm}</span>
                        </div>
                        <span style="font-size:12px;color:var(--md-on-surface-variant);">${sender.name}</span>
                    </div>
                    <div style="${bubbleStyle}">
                        ${m.censored ? `<div style="font-size:11px;color:var(--md-warning);margin-bottom:5px;font-weight:600;">${svgWarnSm}CENSORED</div>` : ''}
                        ${isPhoto ?
                            `<img src="/uploads/${m.photoFile}" alt="Shared photo" style="max-width:min(260px,68vw);max-height:min(340px,52vh);width:auto;height:auto;object-fit:contain;border-radius:18px;cursor:pointer;display:block;background:var(--md-surface-variant);" data-photo="${escapeHtmlBasic(m.photoFile)}" onclick="showLightbox(this.dataset.photo)" onerror="this.onerror=null;this.style.background='var(--md-surface-variant)';this.style.minWidth='120px';this.style.minHeight='120px';this.removeAttribute('src');">` :
                            `<p style="line-height:1.6;margin:0;">${m.text}</p>`
                        }
                    </div>
                    <div style="font-size:11px;color:var(--md-on-surface-variant);opacity:.85;padding:0 4px;display:flex;align-items:center;gap:4px;">
                        ${new Date(m.time).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'})}
                        ${m.read ? ` ${svgDoubleCheck} Read` : ` ${svgDoubleCheck}`}
                        ${m.cost > 0 ? ` &bull; ${m.cost} coins` : ''}
                    </div>
                </div>
            </div>
        `;
    }).join('');

    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#232849">
    <title>Chat: ${user1.name} & ${user2.name} - Admin</title>
    <style>${globalStyles}</style>
</head>
<body>
    ${renderAdminNav('chats')}

    <div class="container admin-shell">
        <div class="admin-head" style="display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap;">
            <h2 class="admin-title">${svgChat} ${user1.name}${svgArrowSm}${user2.name}</h2>
            <span class="status-chip is-info">${chatMessages.length} messages</span>
        </div>

        <div class="admin-card" style="background:var(--md-surface-dim);min-height:400px;">
            ${messagesHtml || '<p class="empty-row" style="text-align:center;">No messages in this conversation</p>'}
        </div>

        <div class="admin-btn-row" style="margin-top:24px;">
            <a href="/admin/users/${user1.id}/view" class="btn btn-outline">View ${user1.name}</a>
            <a href="/admin/users/${user2.id}/view" class="btn btn-outline">View ${user2.name}</a>
        </div>
    </div>

    <script>
        function showLightbox(photo) {
            const overlay = document.createElement('div');
            overlay.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.9);display:flex;align-items:center;justify-content:center;z-index:3000;cursor:pointer;padding:16px;';
            const rawPhoto = String(photo || '');
            const photoUrl = /^(https?:)?\/\//i.test(rawPhoto) || /^(data:|\/)/i.test(rawPhoto) ? rawPhoto : '/uploads/' + rawPhoto;
            const lightboxImg = document.createElement('img');
            lightboxImg.src = photoUrl;
            lightboxImg.alt = 'Shared photo';
            lightboxImg.style.cssText = 'max-width:100%;max-height:100%;border-radius:16px;object-fit:contain;';
            lightboxImg.onerror = function () { this.onerror = null; this.style.background = '#f0f2f5'; this.style.minWidth = '200px'; this.style.minHeight = '200px'; };
            overlay.appendChild(lightboxImg);
            overlay.onclick = () => overlay.remove();
            document.body.appendChild(overlay);
        }
    </script>
</body>
</html>
    `);
});

// ==========================================
// ADMIN NOTIFICATION MANAGEMENT
// ==========================================

// Admin send notification page
app.get('/admin/notifications', requireAdmin, (req, res) => {
    const { filter } = req.query;
    
    let adminNotifications = notifications.filter(n => n.adminSent || n.type === 'admin');
    
    if (filter === 'unread') {
        adminNotifications = adminNotifications.filter(n => !n.read);
    }
    
    const svgPersonSm = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>';
    const svgMegaphone = '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 11 18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/></svg>';
    const svgInbox = '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>';

    const notificationRows = adminNotifications.map(n => {
        const user = users.find(u => u.id === n.userId);
        return `
            <tr>
                <td>
                    <div style="display:flex;align-items:center;gap:10px;">
                        <div style="width:40px;height:40px;border-radius:50%;background:linear-gradient(135deg, var(--md-secondary), #764ba2);display:flex;align-items:center;justify-content:center;color:#fff;overflow:hidden;flex-shrink:0;">
                            ${mainPhoto(user) ? `<img src="${photoSrc(user)}" alt="${user.name}" style="width:100%;height:100%;border-radius:50%;object-fit:cover;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex';">` : ''}<span style="display:${mainPhoto(user) ? 'none' : 'flex'};">${svgPersonSm}</span>
                        </div>
                        <div class="table-user">
                            <span class="table-user-name">${user?.name || 'Unknown'}</span>
                            <span class="table-user-sub">${user?.email || ''}</span>
                        </div>
                    </div>
                </td>
                <td>
                    <div class="table-user-name">${n.title || 'Notification'}</div>
                    <div class="table-user-sub" style="max-width:300px;overflow:hidden;text-overflow:ellipsis;">${n.text}</div>
                </td>
                <td><span class="status-chip ${n.read ? 'is-success' : 'is-pending'}">${n.read ? 'Read' : 'Unread'}</span></td>
                <td class="table-user-sub">${new Date(n.createdAt).toLocaleString()}</td>
            </tr>
        `;
    }).join('');
    
    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#232849">
    <title>Send Notifications - Admin</title>
    <style>${globalStyles}</style>
</head>
<body>
    ${renderAdminNav('notifications')}

    <div class="container admin-shell">
        <div class="grid grid-2">
            <div class="admin-card">
                <div class="admin-head">
                    <h2 class="admin-title">${svgMegaphone} Send Notification</h2>
                </div>

                <form method="POST" action="/admin/notifications/send">
                    <div class="form-group">
                        <label>Send To</label>
                        <select name="recipient" required>
                            <option value="all">All Users</option>
                            <option value="all_males">All Male Users</option>
                            <option value="all_females">All Female Users</option>
                            ${users.filter(u => u.role === 'user').map(u =>
                                `<option value="${u.id}">${u.name} (${u.gender})</option>`
                            ).join('')}
                        </select>
                    </div>

                    <div class="form-group">
                        <label>Title</label>
                        <input type="text" name="title" placeholder="Notification title" required>
                    </div>

                    <div class="form-group">
                        <label>Message</label>
                        <textarea name="message" rows="4" placeholder="Your message..." required></textarea>
                    </div>

                    <div class="form-group">
                        <label>Type</label>
                        <select name="type">
                            <option value="info">Info</option>
                            <option value="success">Success</option>
                            <option value="warning">Warning</option>
                            <option value="promo">Promotion</option>
                        </select>
                    </div>

                    <button type="submit" class="btn btn-primary btn-block">Send Notification</button>
                </form>
            </div>

            <div class="admin-card">
                <div class="admin-head">
                    <h2 class="admin-title">${svgInbox} Sent Notifications</h2>
                </div>

                <div class="admin-quicknav" style="margin-bottom:16px;">
                    <a href="/admin/notifications" class="btn btn-xs ${!filter ? 'btn-primary' : 'btn-outline'}">All</a>
                    <a href="/admin/notifications?filter=unread" class="btn btn-xs ${filter === 'unread' ? 'btn-primary' : 'btn-outline'}">Unread</a>
                </div>

                <div class="table-wrap" style="max-height:440px;overflow-y:auto;">
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th>User</th>
                                <th>Notification</th>
                                <th>Status</th>
                                <th>Sent</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${notificationRows || '<tr><td colspan="4" class="empty-row">No notifications sent yet</td></tr>'}
                        </tbody>
                    </table>
                </div>
            </div>
        </div>
    </div>
</body>
</html>
    `);
});

// Send notification
app.post('/admin/notifications/send', requireAdmin, (req, res) => {
    const { recipient, title, message, type } = req.body;
    
    if (recipient === 'all') {
        notifyAllUsers(title, message, type);
    } else if (recipient === 'all_males') {
        notifyAllMales(title, message, type);
    } else if (recipient === 'all_females') {
        notifyAllFemales(title, message, type);
    } else {
        const userId = parseInt(recipient);
        sendAdminNotification(userId, title, message, type);
    }
    
    return sendToastRedirect(req, res, 'Notification sent successfully.', 'success', '/admin/notifications');
});

// DEDICATED MESSAGES PAGE
app.get('/messages', requireAuth, (req, res) => {
    const user = users.find(u => u.id === req.session.userId);
    if (!user) return res.redirect('/login');

    let inboxHTML;
    if (user.gender === 'male') {
        inboxHTML = generateMaleInbox(user);
    } else {
        const chatPartnerIds = getFemaleChatPartners(user.id);
        inboxHTML = generateFemaleInbox(user, chatPartnerIds);
    }

    const unreadCount = messages.filter(m => m.to === user.id && !m.read).length;

    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#e8465f">
    <title>Messages - FindYourMatch</title>
    <style>${globalStyles}</style>
</head>
<body class="has-bottom-nav">
    <nav class="navbar">
        <div class="container">
            <div class="nav-content">
                <a href="/dashboard" class="logo">
                    <span class="brand-mark" aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.8 8.8c0 5.2-8.8 10.3-8.8 10.3S3.2 14 3.2 8.8A4.7 4.7 0 0 1 12 6.1a4.7 4.7 0 0 1 8.8 2.7Z"></path></svg>
                    </span>
                    <span>FindYourMatch</span>
                </a>
                <div class="nav-actions">
                    <span class="unread-pill ${unreadCount > 0 ? 'has-unread' : 'all-read'}">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H7l-4 3v-6.2A7.5 7.5 0 1 1 20 11.5Z"/></svg>
                        ${unreadCount} unread
                    </span>
                    <a href="/logout" class="icon-button" aria-label="Logout">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/></svg>
                    </a>
                </div>
            </div>
        </div>
    </nav>

    <div class="container messages-shell">
        <div class="section-heading">
            <div>
                <h2 class="page-title">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H7l-4 3v-6.2A7.5 7.5 0 1 1 20 11.5Z"></path></svg>
                    Your Messages
                </h2>
                <p>Tap a conversation to continue chatting</p>
            </div>
        </div>
        ${inboxHTML}
    </div>
    ${getFooter()}
    ${renderBottomNav(user, 'messages')}
</body>
</html>
    `);
});

// Lightweight health endpoint for uptime pingers (keeps Render awake)
app.get('/health', (req, res) => {
    res.status(200).send('OK');
});

// Recurring chat invite scheduler (runs every 15 seconds; due invites send).
const chatInviteTimer = setInterval(() => {
    try { processDueChatInvites(); } catch (err) { console.warn('Chat invite scheduler error:', err.message); }
}, 15000);
if (chatInviteTimer.unref) chatInviteTimer.unref();

// START SERVER
if (require.main === module) {
    server.listen(PORT, () => {
        console.log('╔════════════════════════════════════════╗');
        console.log('║     💕 FINDYOURMATCH IS LIVE! 💕       ║');
        console.log('╠════════════════════════════════════════╣');
        console.log(`║  🌐 http://localhost:${PORT}              ║`);
        console.log('║                                        ║');
        console.log('║  📋 DEFAULT ACCOUNTS:                  ║');
        console.log('║  Admin: admin@site.com / admin123      ║');
        console.log('║  Female: sarah@site.com / password123  ║');
        console.log('║  Male: john@site.com / password123     ║');
        console.log('╚════════════════════════════════════════╝');
    });
}

module.exports = app;