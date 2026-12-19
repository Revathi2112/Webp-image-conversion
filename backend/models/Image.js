const mongoose = require("mongoose");

const imageSchema = new mongoose.Schema(
    {
        originalFileName: { type: String, trim: true },
        fileName: { type: String, required: true, unique: true },
        imageUrl: { type: String, required: true },
        format: { type: String, required: true },
        mimeType: { type: String, default: "image/webp" },
        // Stored permanently in MongoDB Atlas; excluded from normal list queries for speed
        imageData: { type: Buffer, select: false },
        width: Number,
        height: Number,
        originalFormat: String,
        originalSize: { type: Number, required: true },
        finalSize: { type: Number, required: true },
        // Kept in sync with finalSize for backward compatibility with existing frontend
        convertedSize: Number,
        wasOptimized: { type: Boolean, required: true, default: true },
        isAnimated: { type: Boolean, default: false }
    },
    { timestamps: true }
);

module.exports = mongoose.model("Image", imageSchema);