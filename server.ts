import express from "express";
import { createServer as createViteServer } from "vite";
import multer from "multer";
import cors from "cors";
import path from "path";
import fs from "fs";
import Database from "better-sqlite3";
import { GoogleGenAI, Type } from "@google/genai";
import { WebSocketServer, WebSocket } from "ws";
import http from "http";

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });
const PORT = 3000;

// Broadcast to all connected clients
function broadcast(data: any) {
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify(data));
    }
  });
}
const upload = multer({ storage: multer.memoryStorage() });

// Database setup
const db = new Database("waste.db");
db.exec(`
  CREATE TABLE IF NOT EXISTS classifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL,
    confidence REAL,
    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
    image_data TEXT,
    sound_data TEXT
  );
  CREATE TABLE IF NOT EXISTS examples (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL,
    image_data TEXT NOT NULL,
    sound_data TEXT
  );
`);

app.use(cors());
app.use(express.json());

// API Routes
app.post("/api/classify", upload.fields([{ name: 'image', maxCount: 1 }, { name: 'audio', maxCount: 1 }]), async (req, res) => {
  try {
    const files = req.files as { [fieldname: string]: Express.Multer.File[] };
    const imageFile = files['image']?.[0];
    const audioFile = files['audio']?.[0];

    if (!imageFile) {
      return res.status(400).json({ error: "No image provided" });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: "Gemini API key not configured" });
    }

    const ai = new GoogleGenAI({ apiKey });
    
    // Fetch few-shot examples from DB to "train" the model
    const examples = db.prepare("SELECT category, image_data, sound_data FROM examples ORDER BY RANDOM() LIMIT 3").all() as any[];
    
    const parts: any[] = [
      { text: `You are a waste classification expert for a smart bin system. 
      Analyze the provided image and impact sound to classify the item into exactly one of these categories: 
      - paper (lightweight, rustling sound)
      - plastics (hollow thud, flexible or rigid appearance)
      - organic (soft thud, food or plant matter)
      - metal (metallic clink/ring, reflective or heavy appearance)
      
      Decision Logic:
      1. If audio is provided, PRIORITIZE the acoustic analysis. Focus on the sound characteristics (pitch, resonance, duration of impact) to determine the category.
      2. Use the visual data as supplementary information to confirm the acoustic finding or resolve ambiguity.
      3. If no audio is provided, rely on visual form and texture.
      4. Return a JSON object with 'category' (lowercase) and 'confidence' (0-100).` }
    ];

    // Add few-shot examples to the prompt
    examples.forEach(ex => {
      parts.push({ text: `Example of ${ex.category}:` });
      parts.push({
        inlineData: {
          mimeType: "image/png",
          data: ex.image_data,
        },
      });
      if (ex.sound_data) {
        parts.push({
          inlineData: {
            mimeType: "audio/wav", // Assuming wav for examples
            data: ex.sound_data,
          },
        });
      }
      parts.push({ text: `Result: ${ex.category}` });
    });

    parts.push({ text: "Now classify this new item:" });
    parts.push({
      inlineData: {
        mimeType: imageFile.mimetype,
        data: imageFile.buffer.toString("base64"),
      },
    });

    if (audioFile) {
      parts.push({
        inlineData: {
          mimeType: audioFile.mimetype,
          data: audioFile.buffer.toString("base64"),
        },
      });
      parts[0].text += "\nIMPORTANT: Audio data is provided for this item. Prioritize the sound of impact (e.g., metal clinks, plastic thuds, paper rustles) as the primary classification factor.";
    }

    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: [{ parts }],
      config: {
        tools: [{ googleSearch: {} }],
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            category: { 
              type: Type.STRING,
              description: "The waste category (paper, plastics, organic, metal, or unknown)"
            },
            confidence: { 
              type: Type.NUMBER,
              description: "Confidence score from 0 to 100"
            }
          },
          required: ["category", "confidence"]
        }
      },
    });

    const result = JSON.parse(response.text || "{}");
    const category = result.category?.toLowerCase() || "unknown";
    const confidence = result.confidence || 0;
    
    // Save to DB
    const stmt = db.prepare("INSERT INTO classifications (category, confidence, image_data, sound_data) VALUES (?, ?, ?, ?)");
    stmt.run(category, confidence, imageFile.buffer.toString("base64"), audioFile ? audioFile.buffer.toString("base64") : null);

    res.json({ category, confidence });
  } catch (error: any) {
    console.error("Classification error:", error);
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/history", (req, res) => {
  const rows = db.prepare("SELECT * FROM classifications ORDER BY timestamp DESC LIMIT 50").all();
  res.json(rows);
});

app.get("/api/stats", (req, res) => {
  const stats = db.prepare("SELECT category, COUNT(*) as count FROM classifications GROUP BY category").all();
  res.json(stats);
});

app.post("/api/bins/camera", (req, res) => {
  const { id, image } = req.body;
  if (!image) return res.status(400).json({ error: "No image" });
  
  // Broadcast the frame to all connected clients
  broadcast({ type: "camera_frame", binId: id || "bin1", image });
  
  res.json({ success: true });
});

app.post("/api/train", (req, res) => {
  const { category, image_data, sound_data } = req.body;
  if (!category || !image_data) return res.status(400).json({ error: "Missing data" });
  
  const stmt = db.prepare("INSERT INTO examples (category, image_data, sound_data) VALUES (?, ?, ?)");
  stmt.run(category, image_data, sound_data || null);
  res.json({ success: true });
});

// Vite middleware for development
async function setupVite() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static("dist"));
    app.get("*", (req, res) => {
      res.sendFile(path.resolve("dist/index.html"));
    });
  }

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

setupVite();
