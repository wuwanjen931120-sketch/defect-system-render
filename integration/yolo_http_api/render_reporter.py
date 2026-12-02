"""Non-blocking YOLO event/frame uploader for the Render quality website.

Events are persisted locally in SQLite and retried in a background thread.
Frames use a one-slot latest-frame queue and may be dropped when the network is slow.
"""
import atexit
import json
import os
import queue
import sqlite3
import threading
import time
import uuid
from pathlib import Path

import cv2
import requests


class RenderReporter:
    def __init__(self):
        self.base = os.getenv("RENDER_BASE_URL", "").rstrip("/")
        self.key = os.getenv("DEVICE_API_KEY", "")
        self.system = os.getenv("SYSTEM_ID", "")
        self.camera_id = os.getenv("CAMERA_ID", "camera_3")
        self.enabled = bool(self.base and self.key and self.system)
        self.run_id = uuid.uuid4().hex[:12]
        self._track_status = {}
        self._last_frame_enqueued = 0.0
        self._stop = threading.Event()
        self._event_wakeup = threading.Event()
        self._frame_queue = queue.Queue(maxsize=1)
        self._db_lock = threading.Lock()
        self._db = None
        self._event_thread = None
        self._frame_thread = None
        self.timeout = max(1.0, float(os.getenv("RENDER_HTTP_TIMEOUT", "3")))

        if not self.enabled:
            print("[Render] 未設定 RENDER_BASE_URL / DEVICE_API_KEY / SYSTEM_ID；只在本機辨識")
            return
        if not self.base.startswith("https://"):
            raise ValueError("RENDER_BASE_URL 必須為 HTTPS")

        default_db = Path(__file__).with_name("render_outbox.sqlite3")
        db_path = Path(os.getenv("RENDER_OUTBOX_DB", str(default_db))).expanduser()
        db_path.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(str(db_path), timeout=5, check_same_thread=False)
        with self._db_lock:
            self._db.execute("PRAGMA journal_mode=WAL")
            self._db.execute("PRAGMA synchronous=NORMAL")
            self._db.execute("""
                CREATE TABLE IF NOT EXISTS event_outbox (
                    event_id TEXT PRIMARY KEY,
                    payload_json TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    next_attempt REAL NOT NULL DEFAULT 0,
                    last_error TEXT NOT NULL DEFAULT ''
                )
            """)
            self._db.commit()
        pending = self._pending_count()
        if pending:
            print(f"[Render] 本機佇列有 {pending} 筆待補送事件")

        self._event_thread = threading.Thread(
            target=self._event_worker, name="render-event-uploader", daemon=True
        )
        self._frame_thread = threading.Thread(
            target=self._frame_worker, name="render-frame-uploader", daemon=True
        )
        self._event_thread.start()
        self._frame_thread.start()
        self._event_wakeup.set()
        atexit.register(self.close)

    def _pending_count(self):
        if self._db is None:
            return 0
        with self._db_lock:
            row = self._db.execute("SELECT COUNT(*) FROM event_outbox").fetchone()
            return int(row[0] if row else 0)

    def report(self, oid, product, status):
        """Persist a final/updated product event quickly; network work runs elsewhere."""
        if not self.enabled or self._db is None:
            return
        source_status = str(status or "").strip()
        status_value = source_status.upper()
        if status_value == "GOOD":
            status_value = "OK"
        if status_value not in ("OK", "NG"):
            return

        track_key = str(oid)
        previous = self._track_status.get(track_key)
        if previous == "NG" or previous == status_value:
            return

        event_id = f"YOLO-{self.run_id}-{track_key}"
        payload = {
            "system_id": self.system,
            "event_id": event_id,
            "track_id": track_key,
            "product": str(product or "未分類"),
            "status": status_value,
            "source_status": source_status,
            "status_mapping": "GOOD_TO_OK" if source_status.upper() == "GOOD" else "UNCHANGED",
            "source": "YOLO_HTTP_API"
        }
        try:
            now = time.time()
            with self._db_lock:
                self._db.execute("""
                    INSERT INTO event_outbox(event_id, payload_json, created_at, attempts, next_attempt, last_error)
                    VALUES(?, ?, ?, 0, 0, '')
                    ON CONFLICT(event_id) DO UPDATE SET
                        payload_json=excluded.payload_json,
                        next_attempt=0,
                        last_error=''
                """, (event_id, json.dumps(payload, ensure_ascii=False), now))
                self._db.commit()
            self._track_status[track_key] = status_value
            self._event_wakeup.set()
        except sqlite3.Error as exc:
            # Never wait for a remote request in the detector loop; surface local disk failures clearly.
            print("[Render] 本機事件佇列寫入失敗：", exc)

    def _event_worker(self):
        while not self._stop.is_set():
            row = None
            wait_for = 1.0
            try:
                now = time.time()
                with self._db_lock:
                    row = self._db.execute(
                        "SELECT event_id, payload_json, attempts FROM event_outbox "
                        "WHERE next_attempt <= ? ORDER BY created_at LIMIT 1", (now,)
                    ).fetchone()
                    if row is None:
                        next_row = self._db.execute(
                            "SELECT MIN(next_attempt) FROM event_outbox"
                        ).fetchone()
                        if next_row and next_row[0]:
                            wait_for = min(30.0, max(0.25, float(next_row[0]) - now))
                if row is None:
                    self._event_wakeup.wait(wait_for)
                    self._event_wakeup.clear()
                    continue

                event_id, payload_json, attempts = row
                try:
                    response = requests.post(
                        self.base + "/api/device/inspection",
                        json=json.loads(payload_json),
                        headers={"x-device-key": self.key},
                        timeout=self.timeout
                    )
                    response.raise_for_status()
                    with self._db_lock:
                        self._db.execute("DELETE FROM event_outbox WHERE event_id=?", (event_id,))
                        self._db.commit()
                    print("[Render] 品質事件已回報", event_id)
                except Exception as exc:
                    next_attempts = int(attempts) + 1
                    delay = min(300, 2 ** min(next_attempts, 8))
                    with self._db_lock:
                        self._db.execute(
                            "UPDATE event_outbox SET attempts=?, next_attempt=?, last_error=? WHERE event_id=?",
                            (next_attempts, time.time() + delay, str(exc)[:500], event_id)
                        )
                        self._db.commit()
                    print(f"[Render] 事件暫存待重送（{delay} 秒後）：", event_id, exc)
            except sqlite3.Error as exc:
                print("[Render] 本機事件佇列讀取失敗：", exc)
                self._event_wakeup.wait(2.0)
                self._event_wakeup.clear()

    def frame(self, frame):
        """Upload at most one latest JPEG per second without blocking inference on HTTP."""
        if not self.enabled or self._frame_thread is None:
            return
        now = time.monotonic()
        if now - self._last_frame_enqueued < 1:
            return
        img = frame
        if img.shape[1] > 960:
            scale = 960 / img.shape[1]
            img = cv2.resize(img, (960, int(img.shape[0] * scale)))
        ok, jpg = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 65])
        if not ok or len(jpg) > 512 * 1024:
            return
        data = jpg.tobytes()
        self._last_frame_enqueued = now
        item = (data, {
            "Content-Type": "image/jpeg",
            "x-device-key": self.key,
            "x-system-id": self.system,
            "x-camera-id": self.camera_id
        })
        try:
            self._frame_queue.put_nowait(item)
        except queue.Full:
            # Preview frames are best-effort; keep the newest one and discard stale preview data.
            try:
                self._frame_queue.get_nowait()
                self._frame_queue.task_done()
            except queue.Empty:
                pass
            try:
                self._frame_queue.put_nowait(item)
            except queue.Full:
                pass

    def _frame_worker(self):
        while not self._stop.is_set():
            try:
                data, headers = self._frame_queue.get(timeout=0.5)
            except queue.Empty:
                continue
            try:
                response = requests.post(
                    self.base + "/api/device/vision-frame",
                    data=data,
                    headers=headers,
                    timeout=self.timeout
                )
                response.raise_for_status()
            except Exception as exc:
                print("[Render] 畫面上傳失敗（略過舊影格）：", exc)
            finally:
                self._frame_queue.task_done()

    def close(self):
        if self._stop.is_set():
            return
        self._stop.set()
        self._event_wakeup.set()
        if self._event_thread and self._event_thread.is_alive():
            self._event_thread.join(timeout=self.timeout + 1)
        if self._frame_thread and self._frame_thread.is_alive():
            self._frame_thread.join(timeout=1)
        if self._db is not None:
            with self._db_lock:
                self._db.close()
                self._db = None
