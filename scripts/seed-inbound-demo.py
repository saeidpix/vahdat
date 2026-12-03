"""Add sample inbound waybills for testing receipt and release at this branch."""
import json
import os
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path


data_dir = Path(os.environ["APPDATA"]) / "Barnameh"
db_path = data_dir / "autobenz.db"
marker = "barresan-inbound-demo-2026-11-21"


def read_json(db, key, default):
    row = db.execute("SELECT v FROM kv WHERE k=?", (key,)).fetchone()
    return json.loads(row[0]) if row else default


def write_json(db, key, value):
    db.execute("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
               (key, json.dumps(value, ensure_ascii=False, separators=(",", ":"))))


def main():
    db = sqlite3.connect(db_path, timeout=10)
    if db.execute("SELECT 1 FROM waybills WHERE j LIKE ? LIMIT 1", (f'%"demoSeed":"{marker}"%',)).fetchone():
        print("Inbound sample data already exists; no changes made")
        return

    company = read_json(db, "autobenz-company-v1", {})
    branch = company.get("origin")
    if not branch:
        raise SystemExit("Current branch is not configured")
    settings = read_json(db, "autobenz-dashboard-preview-settings-v1", {})
    titles = read_json(db, "autobenz-preview-package-titles-v4", [])
    if not titles:
        raise SystemExit("No package titles configured")
    old_max = max([int(r[0]) for r in db.execute("SELECT id FROM waybills") if str(r[0]).isdigit()] +
                  [int(read_json(db, "autobenz-preview-waybill-sequence-v13", 0))])
    first_seq = db.execute("SELECT COALESCE(MIN(seq),0) FROM waybills").fetchone()[0]
    now = datetime.now(timezone.utc)
    def stamp(minutes):
        return (now - timedelta(minutes=minutes)).isoformat().replace("+00:00", "Z")

    backup_path = data_dir / ("demo-before-inbound-" + datetime.now().strftime("%Y%m%d-%H%M%S") + ".db")
    backup = sqlite3.connect(backup_path)
    try:
        db.backup(backup)
    finally:
        backup.close()

    audit = read_json(db, "autobenz-audit-v25", [])
    audit_no = max([int(a.get("n", 0)) for a in audit] + [0])
    origins = ["آمل", "بابل", "قائمشهر", "ساری"]
    for i in range(4):
        ident = str(old_max + i + 1)
        received = i < 2
        pre = [300000, 0, 160000, 220000][i]
        post = [90000, 250000, 140000, 0][i]
        city = [60000, 85000, 0, 40000][i]
        storage = int(settings.get("storageRate") or 0)
        issue_at, hand_at, receive_at = stamp(240 + i * 35), stamp(180 + i * 35), stamp(25 + i * 8)
        record = {
            "id": ident, "origin": origins[i], "destination": branch,
            "senderName": f"آزمایشی - فرستنده {origins[i]}", "senderMobile": f"0912000030{i+1}",
            "senderPhone": "", "senderAddress": "",
            "recipientName": f"آزمایشی - گیرنده {branch} {i+1}", "recipientMobile": f"0912000040{i+1}",
            "recipientPhone": "", "recipientAddress": "",
            "packages": [{"title": titles[i % len(titles)], "kind": "", "qty": i + 1, "weight": ""}],
            "totalPackages": i + 1,
            "preFare": pre, "postFare": post, "storageFee": storage, "cityFee": city, "otherFee": 0,
            "total": pre + post + storage + city,
            "waybillNotes": "دادهٔ آزمایشی ورودی؛ برای استفادهٔ واقعی نیست",
            "createdAt": issue_at, "handedAt": hand_at,
            "companyPercentAtIssue": int(settings.get("companyPercent", 50)),
            "issuedBy": "demo", "issuedByName": "نمونه‌ساز آزمایشی",
            "driver": "آزمایشی - راننده شمال", "driverId": "D1",
            "status": "منتظر ترخیص" if received else "در مسیر",
            "demoSeed": marker,
        }
        if received:
            record.update(receivedAt=receive_at, readyAt=receive_at,
                          receivedBy="demo", receivedByName="نمونه‌ساز آزمایشی")
        with db:
            db.execute("INSERT INTO waybills(id,seq,j) VALUES(?,?,?)",
                       (ident, first_seq - i - 1, json.dumps(record, ensure_ascii=False, separators=(",", ":"))))
        for event, event_at in [("issue", issue_at), ("handoff", hand_at)] + ([("receive", receive_at)] if received else []):
            audit_no += 1
            audit.append({"n": audit_no, "at": event_at, "user": "نمونه‌ساز آزمایشی",
                          "type": event, "rid": ident, "demoSeed": marker})

    with db:
        write_json(db, "autobenz-audit-v25", audit)
        write_json(db, "autobenz-preview-waybill-sequence-v13", old_max + 4)
    (data_dir / "waybill-seq.json").write_text(json.dumps({"max": old_max + 4}), encoding="utf-8")
    print(f"Added four inbound sample waybills {old_max+1}-{old_max+4} for {branch}")
    print(f"Ready to release: {old_max+1}, {old_max+2}; ready to receive by number: {old_max+3}, {old_max+4}")
    print(f"Pre-change backup: {backup_path}")
    db.close()


if __name__ == "__main__":
    main()
