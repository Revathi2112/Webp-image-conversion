require("dotenv").config();

const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const path = require("path");
const rateLimit = require("express-rate-limit");

const imageRoutes = require("./routes/imageRoutes");

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors({
    origin: process.env.FRONTEND_ORIGIN || "http://localhost:5173"
}));
app.use(express.json());

// Limit upload requests to protect server memory from abuse.
const uploadLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
        success: false,
        message: "Too many upload requests. Please wait a minute and try again."
    }
});

// Serve the converted image files safely.
app.use(
    "/uploads",
    express.static(path.join(__dirname, "uploads"), {
        setHeaders: (res) => {
            res.setHeader("X-Content-Type-Options", "nosniff");
        }
    })
);

// Image API.
app.use("/api/images/upload", uploadLimiter);
app.use("/api/images", imageRoutes);

app.get("/api/health", (req, res) => {
    res.json({ success: true, message: "Backend is running" });
});

async function startServer() {
    try {
        if (!process.env.MONGODB_URI) {
            throw new Error("MONGODB_URI is missing. Add it to backend/.env");
        }

        await mongoose.connect(process.env.MONGODB_URI);
        console.log("MongoDB connected successfully");

        app.listen(PORT, () => {
            console.log(`Backend running at http://localhost:${PORT}`);
        });
    } catch (error) {
        console.error("Could not start backend:", error.message);
        process.exit(1);
    }
}

startServer();