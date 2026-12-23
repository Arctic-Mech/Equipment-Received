#!/usr/bin/env python3
"""The importer's notification step (email_import.queue_arrival_pushes), with a fake Firestore.

What it holds to:
  - a first-ever import (nothing there before) sends nothing, however many rows it writes;
  - only rows that are new in THIS import are announced, and only to people with the job on
    their My Jobs;
  - an old row that reappears under a new id (description corrected on the sheet) stays quiet;
  - the queue it writes is exactly what the worker reads;
  - and above all: a failure anywhere in the notification step never fails the import.
Runs headless — no network, no credentials."""
import sys, types, importlib.util, os, datetime

for name in ["openpyxl", "pdfplumber"]:
    sys.modules[name] = types.ModuleType(name)
g = types.ModuleType("google"); gc = types.ModuleType("google.cloud"); go = types.ModuleType("google.oauth2")
gc.firestore = types.SimpleNamespace(Client=object, SERVER_TIMESTAMP=object())
go.service_account = types.SimpleNamespace(
    Credentials=types.SimpleNamespace(from_service_account_info=staticmethod(lambda x: None)))
sys.modules["google"] = g; sys.modules["google.cloud"] = gc; sys.modules["google.oauth2"] = go
sys.modules["google.cloud.firestore"] = gc.firestore; sys.modules["google.oauth2.service_account"] = go.service_account

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("ei", os.path.join(HERE, "..", "email_import.py"))
ei = importlib.util.module_from_spec(spec); spec.loader.exec_module(ei)

fails = []
def chk(c, m):
    if not c: fails.append(m)


class Snap:
    def __init__(self, i, d): self.id, self._d = i, d
    def to_dict(self): return self._d
class Doc:
    def __init__(self, db, coll, i): self.db, self.coll, self.i = db, coll, i
    def set(self, data, merge=False):
        if self.db.fail_on == ("set", self.coll, self.i): raise RuntimeError("firestore down")
        cur = self.db.store.setdefault(self.coll, {}).setdefault(self.i, {})
        if merge and "pending" in data:
            cur.setdefault("pending", {}).update(data["pending"])
        else:
            cur.update(data)
class Coll:
    def __init__(self, db, name): self.db, self.name = db, name
    def stream(self):
        if self.db.fail_on == ("stream", self.name): raise RuntimeError("firestore down")
        return [Snap(i, d) for i, d in self.db.store.get(self.name, {}).items()]
    def document(self, i): return Doc(self.db, self.name, i)
class FakeDB:
    def __init__(self, store, fail_on=None): self.store, self.fail_on = store, fail_on
    def collection(self, name): return Coll(self, name)


today = datetime.date.today().isoformat()
old = (datetime.date.today() - datetime.timedelta(days=40)).isoformat()
people = {"p-ann": {"savedJobs": ["25-0150"]}, "p-bob": {"savedJobs": ["26-0147"]}, "p-cy": {}}
def row(job, desc, date=today, name="Riverside"):
    return {"jobNumber": job, "jobName": name, "description": desc, "dateReceived": date}

ei.PUSH_SENDER_URL = ""  # no ping in tests

# ---- 1. first-ever import: nothing before -> nothing announced ----
db = FakeDB({"people": dict(people)})
n = ei.queue_arrival_pushes(db, {"a1": row("25-0150", "Ductwork")}, [])
chk(n == 0 and "config" not in db.store, "a first-ever import queued notifications")
n = ei.queue_arrival_pushes(db, {"a1": row("25-0150", "Ductwork")}, None)
chk(n == 0 and "config" not in db.store, "a failed pre-read still queued notifications")

# ---- 2. one genuinely new row on Ann's job; everything else was already there ----
db = FakeDB({"people": dict(people)})
existing = [("a0", "email-auto"), ("a9", "manual")]
docs = {"a0": row("25-0150", "Old duct"), "a1": row("25-0150", "Grilles"),
        "a2": row("99-0001", "Nobody's job"), "a3": row("26-0147", "Corrected typo", date=old)}
n = ei.queue_arrival_pushes(db, docs, existing)
pending = db.store.get("config", {}).get("push-outbox", {}).get("pending", {})
print("queued:", list(pending.values()))
chk(n == 1 and len(pending) == 1, f"expected exactly one message, got {len(pending)}")
item = next(iter(pending.values()), {})
chk(item.get("to") == ["p-ann"], f"wrong recipients: {item.get('to')}")
chk(item.get("body") == "New arrival: Grilles", f"wrong body: {item.get('body')!r}")
chk(item.get("title") == "25-0150 Riverside" and item.get("url") == "?job=25-0150" and item.get("tag") == "job-25-0150",
    f"wrong title/url/tag: {item}")
chk(item.get("kind") == "arrival", "the worker drops anything that isn't a real kind")
# The worker parses createdAt with Date.parse and drops anything older than two days.
ca = item.get("createdAt", "")
chk(ca.endswith("Z") and datetime.datetime.fromisoformat(ca.replace("Z", "+00:00")).tzinfo is not None,
    f"createdAt is not a UTC ISO stamp: {ca!r}")
chk("Old duct" not in str(pending), "a row that was already there was announced again")
chk("Corrected typo" not in str(pending), "an old row under a new id was announced")

# ---- 3. a second message in the same minute does not overwrite the first ----
docs2 = {"a0": row("25-0150", "Old duct"), "b1": row("26-0147", "Pump")}
ei.queue_arrival_pushes(db, docs2, existing)
pending = db.store["config"]["push-outbox"]["pending"]
chk(len(pending) == 2, f"a later import overwrote the queue: {len(pending)} left")

# ---- 4. the import itself survives anything the notification step does ----
calls = {"n": 0}
real = ei.queue_arrival_pushes
def boom(*a, **k):
    calls["n"] += 1
    raise RuntimeError("worker exploded")
ei.queue_arrival_pushes = boom
src = open(os.path.join(HERE, "..", "email_import.py")).read()
start = src.index("    # Last, and fenced off")
fence = src[start:src.index("    return True", start)]
chk("try:" in fence and "except Exception" in fence and "queue_arrival_pushes(" in fence,
    "the call into the notification step is not fenced off in import_master_excel")
# run that exact fenced block
ns = {"queue_arrival_pushes": ei.queue_arrival_pushes, "db": None, "a_docs": {}, "existing_arrivals": [], "print": lambda *a: None}
try:
    exec(compile("\n".join(l[4:] for l in fence.splitlines()), "fence", "exec"), ns)
    survived = True
except Exception:
    survived = False
chk(survived and calls["n"] == 1, "an exception in the notification step escaped into the import")
ei.queue_arrival_pushes = real

# a people read that fails raises out of queue_arrival_pushes, which the fence above catches
db = FakeDB({"people": dict(people)}, fail_on=("stream", "people"))
try:
    ei.queue_arrival_pushes(db, {"a1": row("25-0150", "x")}, [("a0", "email-auto")])
    chk(False, "a failed people read was silently ignored instead of reported")
except RuntimeError:
    pass

# ---- 5. _delete_missing given the pre-read gives the same answer as reading for itself ----
class DelDB(FakeDB):
    def __init__(self, store): super().__init__(store); self.deleted = []; self.streams = 0
    def batch(self):
        outer = self
        class B:
            def delete(self, ref): outer.deleted.append(ref.i)
            def commit(self): pass
        return B()
    def collection(self, name):
        c = super().collection(name); outer = self; orig = c.stream
        def stream():
            outer.streams += 1
            return orig()
        c.stream = stream
        return c
store = {"arrivals": {"a1": {"source": "email-auto"}, "a2": {"source": "email-auto"}, "m1": {"source": "manual"}}}
d1 = DelDB(store); ei._delete_missing(d1, "arrivals", {"a2"})
pre = [(i, d.get("source")) for i, d in store["arrivals"].items()]
d2 = DelDB(store); ei._delete_missing(d2, "arrivals", {"a2"}, existing=pre)
chk(sorted(d1.deleted) == sorted(d2.deleted) == ["a1"], f"pre-read changed what is deleted: {d1.deleted} vs {d2.deleted}")
chk(d2.streams == 0, "with a pre-read handed in, the collection was read a second time")

# ---- 6. the morning list: someone who asked for everything gets ONE summary, not one per job ----
db = FakeDB({"people": {"p-ann": {"savedJobs": ["25-0150"]},
                        "p-all": {"savedJobs": ["25-0150"], "pushScope": "all"}}})
docs = {"n1": row("25-0150", "Grilles"), "n2": row("25-0150", "Duct"), "n3": row("26-0147", "Pump"),
        "n4": row("99-0001", "Valve"), "n5": row("99-0002", "Pipe")}
ei.queue_arrival_pushes(db, docs, [("old", "email-auto")])
items = list(db.store["config"]["push-outbox"]["pending"].values())
mine = [i for i in items if "p-all" in i["to"]]
chk(len(mine) == 1, f"the everything person should get one message, got {len(mine)}")
chk(mine and mine[0]["title"] == "5 new arrivals" and mine[0]["body"] == "2 on your jobs, 3 others"
    and mine[0]["url"] == "?view=feed", f"wrong summary: {mine}")
ann = [i for i in items if "p-ann" in i["to"]]
chk(len(ann) == 1 and ann[0]["title"] == "25-0150 Riverside", f"just-my-jobs person got the wrong thing: {ann}")
chk(len(db.store["config"]["push-outbox"]["pending"]) == 2, "messages overwrote each other in the queue")

print("=" * 50)
if fails:
    print("FAILURES:"); [print("  -", f) for f in fails]; sys.exit(1)
print("PASS  py_push")
