const express = require("express");
const crypto = require("crypto");
const cors = require("cors");
const path = require("path");

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname)));

const PORT = process.env.PORT || 3000;
const COOLDOWN_MS = 30 * 60 * 1000; // 30 دقيقة في السيرفر

// تخزين في الذاكرة (للانتاج الحقيقي استبدله بـ PostgreSQL أو SQLite)
let activeSession = null;
const attendance = [];
const deviceLocks = new Map(); // deviceId -> unlockTimestamp

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371e3;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function rotateToken() {
  if (!activeSession) return;
  activeSession.token = "TOK-" + crypto.randomBytes(8).toString("hex").toUpperCase();
  activeSession.expiresAt = Date.now() + (activeSession.refreshSec + 3) * 1000;
}

// بدء حصة من واجهة الأستاذ
app.post("/api/session/start", (req, res) => {
  const { subjectName, lectureTitle, refreshSec, campus } = req.body;
  if (!subjectName || !campus?.lat || !campus?.lng || !campus?.radius) {
    return res.status(400).json({ error: "بيانات الحصة أو إحداثيات الجامعة ناقصة." });
  }

  activeSession = {
    lectureId: "LEC-" + Date.now(),
    subjectName: String(subjectName).trim(),
    lectureTitle: String(lectureTitle || "حصة").trim(),
    refreshSec: Number(refreshSec) === 15 ? 15 : 30,
    campus: {
      lat: Number(campus.lat),
      lng: Number(campus.lng),
      radius: Number(campus.radius)
    },
    token: "",
    expiresAt: 0
  };
  rotateToken();
  res.json({ session: activeSession });
});

// تدوير الرمز المؤقت دورياً
app.post("/api/session/rotate", (req, res) => {
  if (!activeSession) return res.status(404).json({ error: "لا توجد حصة نشطة." });
  rotateToken();
  res.json({ session: activeSession });
});

// إنهاء الحصة
app.post("/api/session/stop", (req, res) => {
  activeSession = null;
  res.json({ ok: true });
});

// حالة الحصة الحالية
app.get("/api/session/current", (req, res) => {
  res.json({ session: activeSession });
});

// فحص قفل الجهاز من السيرفر
app.get("/api/lock/:deviceId", (req, res) => {
  const unlockAt = deviceLocks.get(req.params.deviceId) || 0;
  const remainingMs = Math.max(0, unlockAt - Date.now());
  res.json({ locked: remainingMs > 0, remainingMs });
});

// تسجيل حضور حقيقي بعد فحص السيرفر
app.post("/api/attendance/check-in", (req, res) => {
  const { fullName, email, dept, deviceId, coords, qrPayload } = req.body;

  if (!activeSession) {
    return res.status(400).json({ error: "لا توجد حصة نشطة حالياً." });
  }
  if (!fullName || fullName.trim().split(/\s+/).length < 3 || !email || !deviceId) {
    return res.status(400).json({ error: "يجب إدخال البريد والاسم الثلاثي الكامل." });
  }
  if (!coords || typeof coords.lat !== "number" || typeof coords.lng !== "number") {
    return res.status(400).json({ error: "إحداثيات GPS مطلوبة." });
  }

  // 1. قفل 30 دقيقة في السيرفر
  const unlockAt = deviceLocks.get(deviceId) || 0;
  if (Date.now() < unlockAt) {
    return res.status(429).json({
      error: "هذا الجهاز مقفل في السيرفر لمدة 30 دقيقة بعد آخر تسجيل حضور.",
      remainingMs: unlockAt - Date.now()
    });
  }

  // 2. التحقق من الرمز وصلاحيته
  if (
    !qrPayload ||
    qrPayload.lectureId !== activeSession.lectureId ||
    qrPayload.token !== activeSession.token ||
    Date.now() > activeSession.expiresAt
  ) {
    return res.status(400).json({ error: "الباركود غير صالح أو منتهي الصلاحية." });
  }

  // 3. التحقق الجغرافي (Haversine)
  const distanceMeters = haversineMeters(
    coords.lat,
    coords.lng,
    activeSession.campus.lat,
    activeSession.campus.lng
  );
  if (distanceMeters > activeSession.campus.radius) {
    return res.status(403).json({
      error: `أنت خارج نطاق الجامعة (${distanceMeters} متر / المسموح ${activeSession.campus.radius} متر).`
    });
  }

  // 4. منع التكرار لنفس الطالب في نفس الحصة
  const duplicate = attendance.some(
    (r) => r.email.toLowerCase() === email.trim().toLowerCase() && r.lectureId === activeSession.lectureId
  );
  if (duplicate) {
    return res.status(409).json({ error: "تم تسجيل حضورك مسبقاً في هذه الحصة." });
  }

  const record = {
    id: crypto.randomUUID(),
    fullName: fullName.trim(),
    email: email.trim().toLowerCase(),
    dept: (dept || "").trim(),
    subjectName: activeSession.subjectName,
    lectureId: activeSession.lectureId,
    lectureTitle: activeSession.lectureTitle,
    distanceMeters,
    deviceId,
    timestamp: new Date().toISOString()
  };

  attendance.push(record);
  deviceLocks.set(deviceId, Date.now() + COOLDOWN_MS);

  res.json({ ok: true, record, lockRemainingMs: COOLDOWN_MS });
});

// جلب سجل الحضور للأستاذ
app.get("/api/attendance", (req, res) => {
  const subject = req.query.subject;
  const rows = subject && subject !== "__ALL__"
    ? attendance.filter((r) => r.subjectName === subject)
    : attendance;
  res.json({ records: rows });
});

app.listen(PORT, () => {
  console.log(`UniAttend server running on http://localhost:${PORT}`);
});