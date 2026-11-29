const express = require("express");
const http = require("http");
const cors = require("cors");
const { Server } = require("socket.io");

// Make sure these route files exist in your 'routes' folder
const authRoutes = require("./routes/auth");
const meetingRoutes = require("./routes/meetings");

const app = express();
const server = http.createServer(app);

// Setup Socket.IO with CORS
const io = new Server(server, {
  cors: {
    origin: "*", // For development. In production, restrict to your frontend URL
    methods: ["GET", "POST"],
  },
});

app.use(cors());
app.use(express.json());

// Routes
app.use("/api/auth", authRoutes);
app.use("/api/meetings", meetingRoutes);

// -------------------- GEMINI AI TRANSLATION ROUTE --------------------
const GEMINI_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.8-flash",
];

const LANG_NAMES = {
  en: "English",
  ne: "Nepali",
  hi: "Hindi",
};

app.post("/api/translate", async (req, res) => {
  const { text, sourceLang, targetLang } = req.body || {};
  const cleanText = typeof text === "string" ? text.trim() : "";

  if (!cleanText || !targetLang) {
    return res.status(400).json({ error: "Missing text or targetLang", ok: false });
  }

  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) {
    return res.status(500).json({ error: "GEMINI_API_KEY is not set on Render", ok: false });
  }

  const targetName = LANG_NAMES[targetLang] || targetLang;
  const sourceName = LANG_NAMES[sourceLang] || "the spoken language";

  let lastStatus = 502;
  let lastError = "AI translation failed";

  for (const model of GEMINI_MODELS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);

    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify({
            systemInstruction: {
              parts: [
                {
                  text: `You are a real-time meeting translator. Translate spoken ${sourceName} into natural ${targetName}. Return ONLY the translated text with no quotes, markdown, or explanations.`,
                },
              ],
            },
            contents: [{ role: "user", parts: [{ text: cleanText }] }],
            generationConfig: {
              maxOutputTokens: 1024,
            },
          }),
          signal: controller.signal,
        }
      );

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        lastStatus = response.status;
        lastError = data?.error?.message || `HTTP ${response.status}`;
        console.error(`[${model}] Gemini error ${response.status}:`, lastError);
        // Stop immediately on invalid/blocked API key
        if (response.status === 401 || response.status === 403) break;
        continue;
      }

      const parts = data?.candidates?.[0]?.content?.parts || [];
      const translated = parts
        .filter((p) => !p.thought && typeof p.text === "string")
        .map((p) => p.text)
        .join("")
        .trim()
        .replace(/^["'“”]+|["'“”]+$/g, "");

      if (translated) {
        return res.json({ translated, model, ok: true });
      }
    } catch (err) {
      console.error(`[${model}] Translation request failed:`, err.message || err);
    } finally {
      clearTimeout(timer);
    }
  }

  return res.status(lastStatus).json({ error: lastError, ok: false });
});

app.get("/", (req, res) => {
  res.send("Chalfal API is running.");
});

// -------------------- SOCKET.IO SIGNALING & TRANSLATION --------------------
// roomCode -> { socketId: { name, muted, videoOff } }
const rooms = {};

io.on("connection", (socket) => {
  console.log("Socket connected:", socket.id);

  // 1. Join Room
  socket.on("join-room", ({ roomCode, name }) => {
    socket.join(roomCode);
    socket.data.roomCode = roomCode;
    socket.data.name = name;

    if (!rooms[roomCode]) rooms[roomCode] = {};
    rooms[roomCode][socket.id] = { name, muted: false, videoOff: false };

    const otherUsers = Object.entries(rooms[roomCode])
      .filter(([id]) => id !== socket.id)
      .map(([id, info]) => ({ socketId: id, ...info }));

    socket.emit("all-users", otherUsers);

    socket.to(roomCode).emit("user-joined", { socketId: socket.id, name });
  });

  // 2. WebRTC Signaling
  socket.on("sending-signal", ({ userToSignal, callerId, signal, name }) => {
    io.to(userToSignal).emit("user-signal", { signal, callerId, name });
  });

  socket.on("returning-signal", ({ callerId, signal }) => {
    io.to(callerId).emit("receiving-returned-signal", { signal, id: socket.id });
  });

  // 3. Chat Messages
  socket.on("chat-message", ({ roomCode, message, name }) => {
    io.to(roomCode).emit("chat-message", {
      message,
      name,
      socketId: socket.id,
      time: new Date().toISOString(),
    });
  });

  // 4. Mute / Video Toggles
  socket.on("toggle-mute", ({ roomCode, muted }) => {
    if (rooms[roomCode] && rooms[roomCode][socket.id]) {
      rooms[roomCode][socket.id].muted = muted;
    }
    socket.to(roomCode).emit("user-toggle-mute", { socketId: socket.id, muted });
  });

  socket.on("toggle-video", ({ roomCode, videoOff }) => {
    if (rooms[roomCode] && rooms[roomCode][socket.id]) {
      rooms[roomCode][socket.id].videoOff = videoOff;
    }
    socket.to(roomCode).emit("user-toggle-video", { socketId: socket.id, videoOff });
  });

  // 5. Screen Sharing
  socket.on("screen-share-started", ({ roomCode }) => {
    socket.to(roomCode).emit("user-screen-share-started", { socketId: socket.id });
  });

  socket.on("screen-share-stopped", ({ roomCode }) => {
    socket.to(roomCode).emit("user-screen-share-stopped", { socketId: socket.id });
  });

  // 6. LIVE TRANSLATION / SUBTITLES
  socket.on("send-interim-subtitle", ({ roomCode, text, sourceLang, name }) => {
    socket.to(roomCode).emit("receive-interim-subtitle", {
      socketId: socket.id,
      text,
      sourceLang,
      name,
    });
  });

  socket.on("send-subtitle", ({ roomCode, text, sourceLang, name }) => {
    socket.to(roomCode).emit("receive-subtitle", {
      socketId: socket.id,
      text,
      sourceLang,
      name,
    });
  });

  // 7. Disconnect
  socket.on("disconnect", () => {
    const roomCode = socket.data.roomCode;
    if (roomCode && rooms[roomCode]) {
      delete rooms[roomCode][socket.id];
      socket.to(roomCode).emit("user-left", { socketId: socket.id });
      if (Object.keys(rooms[roomCode]).length === 0) {
        delete rooms[roomCode];
      }
    }
    console.log("Socket disconnected:", socket.id);
  });
});

// Using Port 5001 to avoid conflicts
const PORT = process.env.PORT || 5001;
server.listen(PORT, () => {
  console.log(`Chalfal server running on port ${PORT}`);
});