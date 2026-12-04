"""Add clearly marked sample data to the current Barresan profile once."""
import json
import os
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path


DATA_DIR = Path(os.environ["APPDATA"]) / "Barnameh"
DB_PATH = DATA_DIR / "autobenz.db"
MARKER = "barresan-demo-seed-2026-11-21"
CUSTOMER_KEY = "autobenz-preview-fixed-customers-v11"
DRIVER_KEY = "autobenz-preview-drivers-v19"
SEQ_KEY = "autobenz-preview-waybill-sequence-v13"


def get_json(db, key, default):
    row = db.execute("SELECT v FROM kv WHERE k = ?", (key,)).fetchone()
    return json.loads(row[0]) if row else default


def put_json(db, key, value):
    db.execute(
        "INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
        (key, json.dumps(value, ensure_ascii=False, separators=(",", ":"))),
    )


def main():
    if not DB_PATH.is_file():
        raise SystemExit("Barresan database was not found")
    db = sqlite3.connect(DB_PATH, timeout=10)
    db.row_factory = sqlite3.Row
    if db.execute("SELECT 1 FROM waybills WHERE j LIKE ? LIMIT 1", (f'%"demoSeed":"{MARKER}"%',)).fetchone():
        print("Demo data already present; no changes made")
        return

    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    backup_path = DATA_DIR / f"demo-before-seed-{stamp}.db"
    backup = sqlite3.connect(backup_path)
    try:
        db.backup(backup)
    finally:
        backup.close()

    destinations = get_json(db, "autobenz-preview-destinations-v2", [])
    titles = get_json(db, "autobenz-preview-package-titles-v4", [])
    if not destinations or not titles:
        raise SystemExit("A destination and package title are required; database backup was created")
    company = get_json(db, "autobenz-company-v1", {})
    settings = get_json(db, "autobenz-dashboard-preview-settings-v1", {})
    start = max([int(row[0]) for row in db.execute("SELECT id FROM waybills") if str(row[0]).isdigit()] + [int(get_json(db, SEQ_KEY, 0))]) + 1
    first_seq = db.execute("SELECT COALESCE(MIN(seq), 0) FROM waybills").fetchone()[0]
    now = datetime.now(timezone.utc)
    senders = [
        ("آزمایشی - فروشگاه البرز", "09120000001"),
        ("آزمایشی - شرکت سپهر", "09120000002"),
        ("آزمایشی - فروشگاه باران", "09120000003"),
        ("آزمایشی - شرکت آفتاب", "09120000004"),
    ]
    receivers = [
        ("آزمایشی - علی نمونه", "09120000101"),
        ("آزمایشی - مریم نمونه", "09120000102"),
        ("آزمایشی - رضا نمونه", "09120000103"),
        ("آزمایشی - نرگس نمونه", "09120000104"),
    ]

    with db:
        for i in range(12):
            sender = senders[i % len(senders)]
            receiver = receivers[(i * 3) % len(receivers)]
            pre = [180000, 250000, 0, 400000][i % 4]
            post = [120000, 0, 310000, 90000][i % 4]
            storage = int(settings.get("storageRate") or 0)
            city = [0, 70000, 120000][i % 3]
            other = [0, 0, 45000][i % 3]
            record = {
                "id": str(start + i),
                "createdAt": (now - timedelta(days=11 - i, hours=i % 5)).isoformat().replace("+00:00", "Z"),
                "origin": company.get("origin") or "تهران",
                "destination": destinations[i % len(destinations)],
                "senderName": sender[0], "senderMobile": sender[1],
                "senderPhone": "", "senderAddress": "",
                "recipientName": receiver[0], "recipientMobile": receiver[1],
                "recipientPhone": "", "recipientAddress": "",
                "packages": [{"title": titles[i % len(titles)], "kind": "", "qty": 1 + i % 3, "weight": ""}],
                "totalPackages": 1 + i % 3,
                "preFare": pre, "postFare": post, "storageFee": storage,
                "cityFee": city, "otherFee": other,
                "total": pre + post + storage + city + other,
                "waybillNotes": "دادهٔ آزمایشی؛ برای استفادهٔ واقعی نیست",
                "companyPercentAtIssue": int(settings.get("companyPercent", 50)),
                "issuedBy": "saeid", "issuedByName": "کاربر آزمایشی",
                "status": "صادرشده", "driver": "",
                "demoSeed": MARKER,
            }
            db.execute(
                "INSERT INTO waybills(id,seq,j) VALUES(?,?,?)",
                (record["id"], first_seq - i - 1, json.dumps(record, ensure_ascii=False, separators=(",", ":"))),
            )

        customers = get_json(db, CUSTOMER_KEY, [])
        customer_seq = int(get_json(db, "autobenz-preview-fixed-customers-seq-v11", 1000))
        for name, mobile in senders:
            if any(c.get("mobile") == mobile for c in customers):
                continue
            customer_seq += 1
            customers.append({"code": str(customer_seq), "name": name, "mobile": mobile,
                              "phone": "", "address": "", "demoSeed": MARKER})
        put_json(db, CUSTOMER_KEY, customers)
        put_json(db, "autobenz-preview-fixed-customers-seq-v11", customer_seq)
        drivers = get_json(db, DRIVER_KEY, [])
        driver_no = max([int(str(d.get("id", "D0"))[1:]) for d in drivers if str(d.get("id", "")).startswith("D") and str(d.get("id", ""))[1:].isdigit()] + [0])
        for name, mobile in [("آزمایشی - راننده شمال", "09120000201"), ("آزمایشی - راننده شرق", "09120000202")]:
            if any(d.get("mobile") == mobile for d in drivers):
                continue
            driver_no += 1
            drivers.append({"id": f"D{driver_no}", "name": name, "mobile": mobile,
                            "active": True, "demoSeed": MARKER})
        put_json(db, DRIVER_KEY, drivers)
        put_json(db, SEQ_KEY, start + 11)

    guard = DATA_DIR / "waybill-seq.json"
    guard.write_text(json.dumps({"max": start + 11}), encoding="utf-8")
    print(f"Added 12 sample waybills ({start}-{start + 11}), 4 sample customers, and 2 sample drivers")
    print(f"Pre-change backup: {backup_path}")
    db.close()


if __name__ == "__main__":
    main()
