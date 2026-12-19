const express = require("express");
const multer = require("multer");
const sharp = require("sharp");
const path = require("path");
const crypto = require("crypto");
const fs = require("fs/promises");
const os = require("os");
const mongoose = require("mongoose");
const JSZip = require("jszip");

const Image = require("../models/Image");

const router = express.Router();

// Keep Sharp memory usage low on 512 MB cloud servers (Render free tier)
sharp.cache(false);
sharp.concurrency(1);

const MAX_ANIMATED_FRAMES = 150;       // Max frames for animated images
const TARGET_MAX_BYTES = 150 * 1024;   // 150 KB target output size (without hurting quality)

// Verified native input formats supported by this Sharp/libvips build.
const ALLOWED_FORMATS = new Set([
    "jpeg",
    "png",
    "webp",
    "gif",
    "tiff",
    "svg",
    "heif" // Covers AVIF (and HEIC if an HEVC decoder is present)
]);

// Stream uploaded files to OS temp directory; single mode allows up to 100 MB, batch mode enforces 10 MB inside route.
const upload = multer({
    dest: os.tmpdir(),
    limits: {
        files: 1,
        fileSize: 100 * 1024 * 1024
    }
});

function validateSvgSafety(buffer) {
    const svgText = buffer.toString("utf8");
    const forbiddenPatterns = [
        /<!DOCTYPE[^>]*\[/i,
        /<!ENTITY/i,
        /<script\b/i,
        /<foreignObject\b/i,
        /\bon[a-z]+\s*=/i,
        /(?:href|xlink:href|src)\s*=\s*["']\s*(?:https?:|file:|ftp:|javascript:|\/\/)/i,
        /url\(\s*["']?\s*(?:https?:|file:|ftp:|javascript:|\/\/)/i
    ];

    return !forbiddenPatterns.some((pattern) => pattern.test(svgText));
}

router.post("/upload", upload.single("image"), async (req, res) => {
    let outputPath = null;
    let convertedBuffer = null;

    try {
        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: "Please choose an image to upload."
            });
        }

        if (!req.file.size || req.file.size === 0) {
            return res.status(400).json({
                success: false,
                message: "The uploaded file is empty."
            });
        }

        const uploadMode = req.query.mode === "batch" ? "batch" : "single";
        const isBatchMode = uploadMode === "batch";

        // Enforce batch-only safety limits (single mode allows large uploads)
        if (isBatchMode && req.file.size > 10 * 1024 * 1024) {
            return res.status(400).json({
                success: false,
                message: "Batch upload limit is 10 MB per image."
            });
        }

        if (process.env.RENDER && isBatchMode && req.file.size > 2 * 1024 * 1024) {
            const handle = await fs.open(req.file.path, "r");
            const headBuf = Buffer.alloc(1024);
            const { bytesRead } = await handle.read(headBuf, 0, 1024, 0);
            await handle.close();

            const headText = headBuf.subarray(0, bytesRead).toString("utf8").trimStart().toLowerCase();
            const isSvgInput =
                path.extname(req.file.originalname || "").toLowerCase() === ".svg" ||
                headText.includes("<svg") ||
                headText.includes("<!doctype svg");

            if (isSvgInput) {
                return res.status(400).json({
                    success: false,
                    message: "In batch mode, SVG files over 2 MB exceed the free 512 MB server memory limit."
                });
            }

            const isAvifInput = headBuf.subarray(4, 12).toString("ascii").startsWith("ftypavif");
            if (req.file.size > 5 * 1024 * 1024 && isAvifInput) {
                return res.status(400).json({
                    success: false,
                    message: "In batch mode, AVIF files over 5 MB exceed the free 512 MB server memory limit."
                });
            }
        }

        const pixelLimit = process.env.RENDER ? 60_000_000 : false;

        // Step 1: Inspect the actual file bytes with Sharp (ignore harmless EXIF warnings).
        let metadata;
        try {
            metadata = await sharp(req.file.path, {
                limitInputPixels: pixelLimit,
                failOn: "none"
            }).metadata();
        } catch (readError) {
            console.error("Sharp metadata error:", readError.message);
            return res.status(400).json({
                success: false,
                message: "Invalid, corrupted, or ultra-high-resolution image (>60 MP on free server)."
            });
        }

        if (!metadata.format || !ALLOWED_FORMATS.has(metadata.format)) {
            return res.status(400).json({
                success: false,
                message: `Unsupported image format (${metadata.format || "unknown"}). Supported formats: JPG, PNG, WebP, GIF, TIFF, AVIF, and SVG.`
            });
        }

        // Step 2: Format-specific safety checks.
        if (metadata.format === "svg") {
            let svgBuffer = await fs.readFile(req.file.path);
            const isSafeSvg = validateSvgSafety(svgBuffer);
            svgBuffer = null; // Free RAM immediately before Sharp rasterizes
            if (!isSafeSvg) {
                return res.status(400).json({
                    success: false,
                    message: "SVG file contains unsafe scripts or external references and was rejected."
                });
            }
        }

        if (
            isBatchMode &&
            process.env.RENDER &&
            (metadata.format === "heif" || metadata.format === "gif") &&
            req.file.size > 5 * 1024 * 1024
        ) {
            return res.status(400).json({
                success: false,
                message: "In batch mode, GIF and AVIF files over 5 MB exceed the free 512 MB server memory limit."
            });
        }

        const isAnimated =
            (metadata.format === "gif" || metadata.format === "webp") &&
            (metadata.pages || 1) > 1;

        if (isAnimated && metadata.pages > MAX_ANIMATED_FRAMES) {
            return res.status(400).json({
                success: false,
                message: `Animated image exceeds the maximum limit of ${MAX_ANIMATED_FRAMES} frames.`
            });
        }

        // Step 3: Configure Sharp options based on format (streaming read + safe pixel cap).
        const needsRotation = Boolean(metadata.orientation && metadata.orientation > 1);
        const sharpOptions = {
            limitInputPixels: pixelLimit,
            failOn: "none",
            sequentialRead: !needsRotation && !isAnimated && metadata.format !== "svg"
        };

        if (isAnimated) {
            sharpOptions.animated = true;
        } else if (metadata.format === "tiff") {
            // Only convert the first page of multi-page TIFF files.
            sharpOptions.page = 0;
        }

        const originalSize = req.file.size;
        const isClientPreOptimized = req.body?.clientPreOptimized === "true";
        const parsedClientSize = Number.parseInt(req.body?.clientOriginalSize, 10);
        const hasValidClientMeta =
            isClientPreOptimized &&
            Number.isFinite(parsedClientSize) &&
            parsedClientSize > 0;

        const effectiveOriginalSize = hasValidClientMeta ? parsedClientSize : originalSize;
        const isAlreadyWebp = !hasValidClientMeta && metadata.format === "webp";
        const totalPixels = (metadata.width || 0) * (metadata.height || 0);
        const isHeavyImage = originalSize > 1.5 * 1024 * 1024 || totalPixels > 12_000_000;
        const encodingEffort = isHeavyImage ? (uploadMode === "single" ? 2 : 1) : 3;

        const detectedFormat =
            metadata.format === "heif" && metadata.compression === "av1"
                ? "avif"
                : metadata.format === "heif"
                    ? "heic"
                    : metadata.format;

        const allowedClientFormats = new Set(["jpg", "jpeg", "jfif", "png", "webp", "avif", "svg"]);
        const rawClientFmt = String(req.body?.clientOriginalFormat || "").toLowerCase();
        const effectiveOriginalFormat =
            hasValidClientMeta && allowedClientFormats.has(rawClientFmt)
                ? rawClientFmt
                : detectedFormat;

        const finalFormat = "webp";
        const fileExtension = ".webp";

        const uploadDirectory = path.join(__dirname, "../uploads/images");
        await fs.mkdir(uploadDirectory, { recursive: true });

        const fileName = `${crypto.randomUUID()}${fileExtension}`;
        outputPath = path.join(uploadDirectory, fileName);

        // Step 4 & 5: Convert to WebP (Preserve crisp quality, ensure smaller than original).
        let outputInfo;
        let wasOptimized = true;
        let finalSize;

        try {
            let basePipeline = sharp(req.file.path, sharpOptions);
            if (needsRotation) basePipeline = basePipeline.rotate();

            if (!isAnimated && totalPixels > 16_000_000) {
                basePipeline = basePipeline.resize({
                    width: 3840,
                    height: 3840,
                    fit: "inside",
                    withoutEnlargement: true
                });
            }

            if (isHeavyImage && (!isAlreadyWebp || originalSize > TARGET_MAX_BYTES)) {
                outputInfo = await basePipeline
                    .webp({
                        quality: uploadMode === "single" ? 80 : 75,
                        alphaQuality: 85,
                        effort: encodingEffort,
                        smartSubsample: true
                    })
                    .toFile(outputPath);

                finalSize = outputInfo.size;

                // Ensure output is smaller than original without damaging quality
                if (finalSize >= effectiveOriginalSize && !isAnimated) {
                    let retryPipeline = sharp(req.file.path, sharpOptions);
                    if (needsRotation) retryPipeline = retryPipeline.rotate();
                    if (totalPixels > 16_000_000) {
                        retryPipeline = retryPipeline.resize({
                            width: 3840,
                            height: 3840,
                            fit: "inside",
                            withoutEnlargement: true
                        });
                    }
                    const retryInfo = await retryPipeline
                        .webp({
                            quality: 70,
                            alphaQuality: 80,
                            effort: 2,
                            smartSubsample: true
                        })
                        .toFile(outputPath);
                    finalSize = retryInfo.size;
                    outputInfo = retryInfo;
                }

                wasOptimized = true;
            } else {
                // High-quality first pass (0 visible quality loss)
                let firstPass = await basePipeline
                    .webp({
                        quality: 80,
                        alphaQuality: 85,
                        effort: encodingEffort,
                        smartSubsample: true
                    })
                    .toBuffer({ resolveWithObject: true });

                convertedBuffer = firstPass.data;
                outputInfo = firstPass.info;
                firstPass = null;

                // For small PNG/SVG graphics (<= 500 KB), also check lossless WebP (0% quality loss)
                if ((metadata.format === "png" || metadata.format === "svg") && originalSize <= 500 * 1024) {
                    let losslessPipeline = sharp(req.file.path, sharpOptions);
                    if (needsRotation) losslessPipeline = losslessPipeline.rotate();

                    let losslessPass = await losslessPipeline
                        .webp({
                            lossless: true,
                            effort: encodingEffort
                        })
                        .toBuffer({ resolveWithObject: true });

                    if (losslessPass.data.length < convertedBuffer.length) {
                        convertedBuffer = null;
                        convertedBuffer = losslessPass.data;
                        outputInfo = losslessPass.info;
                    }
                    losslessPass = null;
                }

                // Gentle quality step-down (floor = 72) so quality is NEVER damaged
                const needsSmaller =
                    convertedBuffer.length > TARGET_MAX_BYTES ||
                    convertedBuffer.length >= effectiveOriginalSize;

                if (!isHeavyImage && needsSmaller && !isAlreadyWebp) {
                    const qualitiesToTry = isAnimated ? [65] : [75, 72];

                    for (const quality of qualitiesToTry) {
                        let qPipeline = sharp(req.file.path, sharpOptions);
                        if (needsRotation) qPipeline = qPipeline.rotate();

                        let qPass = await qPipeline
                            .webp({
                                quality,
                                alphaQuality: 80,
                                effort: 2,
                                smartSubsample: true
                            })
                            .toBuffer({ resolveWithObject: true });

                        if (qPass.data.length < convertedBuffer.length) {
                            convertedBuffer = null;
                            convertedBuffer = qPass.data;
                            outputInfo = qPass.info;
                        }
                        qPass = null;

                        if (
                            convertedBuffer.length <= TARGET_MAX_BYTES &&
                            convertedBuffer.length < effectiveOriginalSize
                        ) {
                            break;
                        }
                    }
                }

                const convertedWebpSize = convertedBuffer.length;
                wasOptimized =
                    !isAlreadyWebp ||
                    convertedWebpSize < effectiveOriginalSize;

                if (wasOptimized) {
                    await fs.writeFile(outputPath, convertedBuffer);
                    finalSize = convertedWebpSize;
                } else {
                    await fs.copyFile(req.file.path, outputPath);
                    finalSize = originalSize;
                }

                convertedBuffer = null;
            }
        } catch (convertError) {
            console.error("Sharp conversion error:", convertError.message);
            if (outputPath) {
                await fs.unlink(outputPath).catch(() => {});
            }
            const details = (convertError.message || "").toLowerCase();
            if (
                metadata.format === "heif" &&
                (details.includes("hevc") || details.includes("compression") || details.includes("unsupported"))
            ) {
                return res.status(400).json({
                    success: false,
                    message: "HEIC (HEVC) images require an HEVC decoder not included in the prebuilt Sharp library. AVIF and other formats are supported."
                });
            }

            return res.status(400).json({
                success: false,
                message: "Image could not be decoded or converted. The file may be corrupted or use an unsupported codec."
            });
        }

        const rawOriginalName =
            (hasValidClientMeta && req.body?.clientOriginalFileName) ||
            req.file.originalname ||
            "uploaded-image";
        const originalFileName = path.basename(rawOriginalName).slice(0, 180);

        const finalWidth = wasOptimized
            ? (outputInfo.width || metadata.width)
            : metadata.width;
        const finalHeight = wasOptimized
            ? (isAnimated
                ? (outputInfo.pageHeight || metadata.height || outputInfo.height)
                : (outputInfo.height || metadata.height))
            : (isAnimated
                ? (metadata.pageHeight || metadata.height)
                : metadata.height);

        // Step 7: Save metadata in MongoDB.
        const savedImage = await Image.create({
            originalFileName,
            fileName,
            imageUrl: `/uploads/images/${fileName}`,
            format: finalFormat,
            width: finalWidth,
            height: finalHeight,
            originalFormat: effectiveOriginalFormat,
            originalSize: effectiveOriginalSize,
            finalSize,
            convertedSize: finalSize,
            wasOptimized,
            isAnimated
        });

        return res.status(201).json({
            success: true,
            message: wasOptimized
                ? "Image converted to WebP and saved successfully."
                : "Original WebP kept (already optimal; re-encoding was not smaller).",
            image: savedImage
        });
    } catch (error) {
        if (outputPath) {
            await fs.unlink(outputPath).catch(() => {});
        }

        console.error("Image upload/conversion error:", error);
        return res.status(500).json({
            success: false,
            message: "Server error while saving the image."
        });
    } finally {
        convertedBuffer = null;
        if (req.file?.path) {
            await fs.unlink(req.file.path).catch(() => {});
        }
    }
});

// GET /api/images?page=1&limit=5 (Paginated list)
router.get("/", async (req, res) => {
    try {
        const parsedPage = Number.parseInt(req.query.page, 10);
        const parsedLimit = Number.parseInt(req.query.limit, 10);

        const page = Number.isNaN(parsedPage) || parsedPage < 1 ? 1 : parsedPage;
        const limit = Number.isNaN(parsedLimit) || parsedLimit < 1
            ? 5
            : Math.min(parsedLimit, 50);

        const skip = (page - 1) * limit;

        const [images, totalImages] = await Promise.all([
            Image.find().sort({ createdAt: -1 }).skip(skip).limit(limit),
            Image.countDocuments()
        ]);

        const totalPages = Math.max(1, Math.ceil(totalImages / limit));

        res.json({
            success: true,
            images,
            pagination: {
                page,
                limit,
                totalImages,
                totalPages,
                hasNextPage: page < totalPages,
                hasPrevPage: page > 1
            }
        });
    } catch (error) {
        console.error("Could not fetch images:", error);
        res.status(500).json({
            success: false,
            message: "Could not fetch images."
        });
    }
});

// GET /api/images/:id/download (Forces browser download with clean WebP filename)
router.get("/:id/download", async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid image ID."
            });
        }

        const image = await Image.findById(id);
        if (!image) {
            return res.status(404).json({
                success: false,
                message: "Image not found."
            });
        }

        const safeStoredName = path.basename(image.fileName);
        const filePath = path.join(__dirname, "../uploads/images", safeStoredName);

        try {
            await fs.access(filePath);
        } catch {
            return res.status(404).json({
                success: false,
                message: "Image file is missing on the server."
            });
        }

        const baseName = path
            .parse(image.originalFileName || "converted-image")
            .name
            .replace(/[^a-zA-Z0-9._-]/g, "_");
        const downloadName = `${baseName || "converted-image"}.${image.format || "webp"}`;

        return res.download(filePath, downloadName);
    } catch (error) {
        console.error("Image download error:", error);
        return res.status(500).json({
            success: false,
            message: "Could not download image."
        });
    }
});

// POST /api/images/download-zip (Downloads multiple converted images as a single ZIP)
router.post("/download-zip", async (req, res) => {
    try {
        const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
        const validIds = ids.filter((id) => mongoose.Types.ObjectId.isValid(id)).slice(0, 50);

        if (validIds.length === 0) {
            return res.status(400).json({
                success: false,
                message: "No valid image IDs provided for ZIP download."
            });
        }

        const images = await Image.find({ _id: { $in: validIds } });
        if (images.length === 0) {
            return res.status(404).json({
                success: false,
                message: "No matching images found."
            });
        }

        const zip = new JSZip();
        const usedNames = new Map();
        let addedCount = 0;

        for (const image of images) {
            const safeStoredName = path.basename(image.fileName);
            const filePath = path.join(__dirname, "../uploads/images", safeStoredName);

            let fileBuffer;
            try {
                fileBuffer = await fs.readFile(filePath);
            } catch {
                continue;
            }

            const baseName = path
                .parse(image.originalFileName || "converted-image")
                .name
                .replace(/[^a-zA-Z0-9._-]/g, "_") || "converted-image";
            const ext = `.${image.format || "webp"}`;

            const count = (usedNames.get(`${baseName}${ext}`) || 0) + 1;
            usedNames.set(`${baseName}${ext}`, count);
            const entryName = count === 1 ? `${baseName}${ext}` : `${baseName} (${count})${ext}`;

            zip.file(entryName, fileBuffer);
            addedCount += 1;
        }

        if (addedCount === 0) {
            return res.status(404).json({
                success: false,
                message: "Image files are no longer available on the server."
            });
        }

        const zipBuffer = await zip.generateAsync({
            type: "nodebuffer",
            compression: "DEFLATE",
            compressionOptions: { level: 6 }
        });

        res.setHeader("Content-Type", "application/zip");
        res.setHeader("Content-Disposition", 'attachment; filename="converted-webp-images.zip"');
        return res.send(zipBuffer);
    } catch (error) {
        console.error("Batch ZIP download error:", error);
        return res.status(500).json({
            success: false,
            message: "Could not create ZIP file."
        });
    }
});

// DELETE /api/images (Deletes ALL images — files from disk + records from MongoDB)
// NOTE: This route MUST come before "/:id" so it matches correctly.
router.delete("/", async (req, res) => {
    try {
        const allImages = await Image.find();

        if (allImages.length === 0) {
            return res.json({
                success: true,
                message: "No images to delete.",
                deletedCount: 0
            });
        }

        const uploadDirectory = path.join(__dirname, "../uploads/images");
        let deletedFiles = 0;

        for (const image of allImages) {
            const safeStoredName = path.basename(image.fileName);
            const filePath = path.join(uploadDirectory, safeStoredName);
            try {
                await fs.unlink(filePath);
                deletedFiles += 1;
            } catch (unlinkError) {
                if (unlinkError.code !== "ENOENT") {
                    console.error("Failed to delete file:", filePath, unlinkError.message);
                }
            }
        }

        const result = await Image.deleteMany({});

        return res.json({
            success: true,
            message: `Deleted ${result.deletedCount} image(s) successfully.`,
            deletedCount: result.deletedCount,
            deletedFiles
        });
    } catch (error) {
        console.error("Delete all images error:", error);
        return res.status(500).json({
            success: false,
            message: "Could not delete all images."
        });
    }
});

// DELETE /api/images/:id (Removes file from disk and record from MongoDB)
router.delete("/:id", async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid image ID."
            });
        }

        const image = await Image.findById(id);
        if (!image) {
            return res.status(404).json({
                success: false,
                message: "Image not found."
            });
        }

        const safeStoredName = path.basename(image.fileName);
        const filePath = path.join(__dirname, "../uploads/images", safeStoredName);

        try {
            await fs.unlink(filePath);
        } catch (unlinkError) {
            if (unlinkError.code !== "ENOENT") {
                throw unlinkError;
            }
        }

        await Image.findByIdAndDelete(id);

        return res.json({
            success: true,
            message: "Image deleted successfully.",
            deletedId: id
        });
    } catch (error) {
        console.error("Image delete error:", error);
        return res.status(500).json({
            success: false,
            message: "Could not delete image."
        });
    }
});

// Multer errors are handled here.
router.use((error, req, res, next) => {
    if (error instanceof multer.MulterError) {
        let message = error.message;
        if (error.code === "LIMIT_FILE_COUNT") {
            message = "Please upload only one image at a time.";
        } else if (error.code === "LIMIT_FILE_SIZE") {
            message = "File exceeds the 100 MB upload limit.";
        }
        return res.status(400).json({ success: false, message });
    }

    if (error) {
        return res.status(400).json({ success: false, message: error.message });
    }

    next();
});

module.exports = router;