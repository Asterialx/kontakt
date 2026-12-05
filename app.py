import argparse
import json
import os
import re
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

from providers import MCPClient, MCPToolError, classify, matches, money

ROOT = Path(__file__).resolve().parent
for line in (ROOT / ".env").read_text(encoding="utf-8-sig").splitlines() if (ROOT / ".env").exists() else []:
    if line.strip() and not line.lstrip().startswith("#"):
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip())

PROFILE_PATH = ROOT / os.getenv("WORKSHOP_PROFILE", "workshop.json")
PROFILE = json.loads(PROFILE_PATH.read_text(encoding="utf-8-sig"))
MODE = os.getenv("PAYMENT_MODE", "mock")
TOKEN = os.getenv("YOOKASSA_MCP_TOKEN", "")
SHOP = os.getenv("YOOKASSA_SHOP_ID", "")
AI_KEY = os.getenv("ROUTERAI_API_KEY", "")
MODEL = os.getenv("ROUTERAI_MODEL", "")
PORT = int(os.getenv("PORT", "8787"))
DB = os.getenv("REPAIR_DB", str(ROOT / "repair.sqlite3"))
CLARIFY = "Уточните, какие работы вы выбираете. Условия или лимит сначала нужно согласовать."
LOCKED = {"PAYMENT_CREATION_UNKNOWN", "PENDING", "PAID", "CANCELED", "REVIEW"}
ASSETS = {
    **{f"/assets/{name}.svg": "image/svg+xml" for name in (
        "paid", "pending", "review", "step-done", "step-active", "step-later")},
    "/assets/Manrope.ttf": "font/ttf",
    "/assets/JetBrainsMono.ttf": "font/ttf",
}


class Problem(Exception):
    pass


class DepositRefundFound(Problem):
    pass


def now():
    return datetime.now(timezone.utc).isoformat()


def encode(value):
    return json.dumps(value, ensure_ascii=False)


def connect():
    db = sqlite3.connect(DB)
    db.row_factory = sqlite3.Row
    return db


def init():
    with closing(connect()) as db, db:
        db.execute("""CREATE TABLE IF NOT EXISTS cases
                    (id TEXT PRIMARY KEY, rev INTEGER NOT NULL, data TEXT NOT NULL)""")
        db.execute("""CREATE TABLE IF NOT EXISTS audit
                    (seq INTEGER PRIMARY KEY, case_id TEXT NOT NULL, time TEXT NOT NULL,
                     event TEXT NOT NULL, detail TEXT NOT NULL)""")


def read(case_id):
    with closing(connect()) as db:
        row = db.execute("SELECT rev,data FROM cases WHERE id=?", (case_id,)).fetchone()
    if row is None:
        raise Problem("Заявка не найдена.")
    return row["rev"], json.loads(row["data"])


def audit(db, case_id, event, detail):
    db.execute("INSERT INTO audit(case_id,time,event,detail) VALUES (?,?,?,?)",
               (case_id, now(), event, encode(detail)))


def update(case_id, rev, case, event, detail=None):
    with closing(connect()) as db, db:
        change = db.execute("UPDATE cases SET rev=rev+1,data=? WHERE id=? AND rev=?",
                            (encode(case), case_id, rev))
        if change.rowcount != 1:
            raise Problem("Заявка изменилась. Проверьте актуальные данные.")
        audit(db, case_id, event, detail or {})
    return rev + 1


def tool_event(case_id, name):
    with closing(connect()) as db, db:
        audit(db, case_id, name, {"mode": MODE})


def field(data, key, max_size=1000):
    value = data.get(key, "")
    if not isinstance(value, str) or len(value.strip()) > max_size:
        raise Problem("Проверьте длину полей.")
    return value.strip()


def cents(value, minimum=0):
    if type(value) is not int or not minimum <= value <= 100000000:
        raise Problem("Проверьте сумму.")
    return value


def catalog():
    return {entry["id"]: entry for entry in PROFILE.get("catalog", [])}


def create(data):
    case_id = uuid4().hex
    device = field(data, "device", 80)
    diagnosis = field(data, "diagnosis", 2500)
    if not device or not diagnosis:
        raise Problem("Укажите устройство и диагноз.")
    supplied = data.get("items")
    if not isinstance(supplied, list) or not 1 <= len(supplied) <= 8:
        raise Problem("Добавьте от одной до восьми работ.")
    items = []
    price_list = catalog()
    for entry in supplied:
        if not isinstance(entry, dict):
            raise Problem("Проверьте позиции сметы.")
        catalog_id = field(entry, "catalog_id", 64)
        if catalog_id:
            if catalog_id not in price_list:
                raise Problem("Позиция уже недоступна в прайсе. Обновите страницу.")
            entry = price_list[catalog_id]
        name, keyword = field(entry, "name", 94), field(entry, "keyword", 35)
        if not name or not keyword:
            raise Problem("Для каждой работы нужны название и ключевое слово.")
        items.append({"id": str(len(items) + 1), "name": name, "cents": cents(entry.get("cents"), 1),
                      "keyword": keyword.lower().replace("ё", "е"),
                      **({"catalog_id": catalog_id} if catalog_id else {})})
    deposit = cents(data.get("deposit", 0))
    deposit_id = field(data, "deposit_id", 100)
    if MODE == "live" and bool(deposit) != bool(deposit_id):
        raise Problem("Для зачёта укажите и ID, и сумму ранее оплаченной диагностики.")
    rules = field(data, "rules", 1600) or PROFILE["rules"]
    diagnosis_sentence = diagnosis if diagnosis[-1] in ".!?" else diagnosis + "."
    case = {"device": device, "diagnosis": diagnosis, "items": items, "deposit": deposit,
            "deposit_id": deposit_id, "rules": rules, "state": "OPEN", "mode": MODE,
            "shop_id": SHOP if MODE == "live" else "",
            "demo": MODE == "mock" and data.get("demo") is True,
            "messages": [{"role": "agent", "at": now(),
                         "text": f"Здравствуйте! Мастер завершил диагностику. {diagnosis_sentence} "
                         "Расскажу о работах и стоимости. Что хотите уточнить?"}]}
    with closing(connect()) as db, db:
        db.execute("INSERT INTO cases VALUES (?,1,?)", (case_id, encode(case)))
        audit(db, case_id, "created", {"estimate": 1})
    return case_id


def check_mode(case):
    if case["mode"] != MODE:
        raise Problem("Заявка создана в другом платёжном режиме.")
    if MODE == "live" and case.get("shop_id") != SHOP:
        raise Problem("Заявка привязана к другому магазину или требует ручной сверки.")


def tool(client, case_id, name, args):
    client.prepare(name, args)
    tool_event(case_id, name)
    return client.call(name, args)


def credit(case_id, case, client=None):
    if not case["deposit"]:
        return 0
    if MODE == "mock":
        return case["deposit"]
    payment_id = case["deposit_id"]
    payment = tool(client, case_id, "get_payment", {"id": payment_id})
    if not matches(payment, payment_id, case["deposit"]) or payment.get("status") != "succeeded":
        raise Problem("Мастерской нужно проверить платёж за диагностику.")
    result = tool(client, case_id, "get_refunds", {"payment_id": payment_id})
    refunds = result.get("items")
    if isinstance(refunds, list) and any(
        isinstance(refund, dict) and refund.get("payment_id") == payment_id
        and isinstance(refund.get("id"), str) and refund["id"] for refund in refunds
    ):
        raise DepositRefundFound("По предоплате за диагностику найден возврат. Проверьте сумму зачёта.")
    if refunds != [] or result.get("next_cursor") not in (None, ""):
        raise ValueError("MCP не подтвердил отсутствие возвратов.")
    return case["deposit"]


def format_price(amount):
    rubles, kopecks = divmod(amount, 100)
    price = f"{rubles:,}".replace(",", " ")
    return f"{price},{kopecks:02d} ₽" if kopecks else f"{price} ₽"


def budget_scope(line):
    if re.search(r"\b(доплат\w*|остат\w*)\b", line):
        return "due"
    if re.search(r"\b(весь|всю|все|полн\w*|общ\w*)\s+(ремонт\w*|работ\w*|стоимост\w*|сумм\w*)\b", line):
        return "total"
    return None


def budget_reply(case_id, case, line):
    normalized = line.lower().replace("ё", "е")
    previous = case.get("clarification")
    scope = budget_scope(normalized)
    if previous and scope and re.fullmatch(r"лимит на (?:всю работу|доплату)\.?", normalized):
        estimate = previous
    elif re.search(r"\b(если|лимит|улож\w*|не дороже|при условии|бюджет)\b", normalized):
        found = re.search(r"\b(\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d{1,7})\s*(?:₽|руб\w*|[.!?]?$)", normalized)
        items = [item for item in case["items"] if item["keyword"] in normalized]
        if not found or len(items) != 1:
            return None
        limit = int(re.sub(r"\s", "", found.group(1))) * 100
        total = items[0]["cents"]
        deposit = case["deposit"] if MODE == "mock" or not case["deposit"] else None
        due = max(0, total - deposit) if deposit is not None else None
        estimate = {"kind": "budget_scope", "limit": limit, "total": total, "due": due}
    else:
        return None
    total, due = estimate["total"], estimate["due"]
    reply = f"Выбранная работа стоит {format_price(total)}."
    if due is not None and due != total:
        reply += f" С зачётом диагностики доплата — {format_price(due)}."
    if not scope:
        case["clarification"] = estimate
        return reply + " Лимит относится ко всей стоимости или к доплате?"
    case.pop("clarification", None)
    if scope == "due" and due is None:
        try:
            paid = credit(case_id, case, MCPClient(TOKEN))
        except Problem as error:
            return reply + " " + str(error)
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            return reply + " Не удалось проверить диагностику. Попробуйте позже."
        due = max(0, total - paid)
        reply += f" С зачётом диагностики доплата — {format_price(due)}."
    amount = due if scope == "due" else total
    if amount > estimate["limit"]:
        return reply + " В указанный лимит сумма не укладывается. Хотите изменить выбор работ?"
    return reply + " Сумма укладывается в ваш лимит. Если вы выбираете эту работу, напишите об этом прямо."


def message(case_id, case, rev, data):
    if case["state"] in LOCKED and case["state"] != "PAID":
        raise Problem("Для этой заявки уже зафиксирован результат подтверждения.")
    line = field(data, "text", 1000)
    if not line:
        raise Problem("Введите сообщение.")
    if len(case["messages"]) > 120:
        raise Problem("Достигнут лимит сообщений заявки.")
    if case["state"] == "PAID":
        facts = {
            "device": case["device"],
            "diagnosis": case["diagnosis"],
            "rules": case["rules"],
            "order": case["order"],
            "items": case["confirmed"]["items"],
            "confirmed_items": [item["name"] for item in case["confirmed"]["items"]],
        }
        try:
            decision = classify(line, facts, case["messages"][-8:], AI_KEY, MODEL)
            model_reply = decision.get("reply") if isinstance(decision, dict) else None
        except (OSError, ValueError, TypeError, AttributeError, IndexError, KeyError):
            model_reply = None
        if isinstance(model_reply, str) and 2 <= len(model_reply.strip()) <= 600:
            reply = model_reply.strip()
        else:
            works = ", ".join(facts["confirmed_items"])
            reply = f"Наряд {case['order']['number']} ({works}) оплачен и передан в работу. {case['rules']}"
        append_message(case_id, case, rev, line, reply, "post_paid_qa")
        return
    reply = budget_reply(case_id, case, line)
    if reply is not None:
        case.pop("draft", None)
        case["state"] = "OPEN"
        append_message(case_id, case, rev, line, reply, "clarify")
        return
    case.pop("clarification", None)
    # Only workshop facts and dialogue context reach the classifier.
    facts = {key: case[key] for key in ("device", "diagnosis", "rules", "items")}
    try:
        decision = classify(line, facts, case["messages"][-8:], AI_KEY, MODEL)
        intent, evidence = decision.get("intent"), decision.get("evidence")
        model_reply = decision.get("reply")
        if not isinstance(intent, str):
            intent = "unknown"
    except (OSError, ValueError, TypeError, AttributeError, IndexError, KeyError):
        intent, evidence, model_reply = "unavailable", None, None
    ids = {item["id"] for item in case["items"]}
    if re.search(r"\b(если|лимит|улож\w*|при условии|не дороже|бюджет|до\s+\d)\b", line.lower()):
        intent = "clarify"
    chosen = (intent == "select" and isinstance(evidence, dict) and bool(evidence)
              and evidence.keys() <= ids
              and all(isinstance(q, str) and q.strip() and q in line for q in evidence.values()))
    reply = CLARIFY
    if intent in {"diagnosis", "rules", "price"}:
        reply = {
            "diagnosis": case["diagnosis"],
            "rules": case["rules"],
            "price": "По смете: " + "; ".join(
                f"{item['name']} — {format_price(item['cents'])}" for item in case["items"]
            ) + ". Напишите, какие работы вы выбираете."
        }[intent]
    else:
        case.pop("draft", None)
        case["state"] = "OPEN"
    if isinstance(model_reply, str) and 2 <= len(model_reply.strip()) <= 600 and intent not in {"select", "unavailable"}:
        reply = model_reply.strip()
    if intent == "unavailable":
        reply = "Сейчас возникла проблема с обработкой сообщения. Попробуйте ещё раз."
    if chosen:
        items = [item for item in case["items"] if item["id"] in evidence]
        total = sum(item["cents"] for item in items)
        try:
            client = MCPClient(TOKEN) if MODE == "live" and case["deposit"] else None
            paid = credit(case_id, case, client)
            if total <= paid:
                raise Problem("Зачёт покрывает выбранные работы. Мастерской нужно проверить расчёт.")
        except Problem as error:
            reply = str(error)
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            reply = "Не удалось проверить диагностику. Попробуйте повторить выбор работ позже."
        else:
            case["draft"] = {"id": uuid4().hex, "items": items, "evidence": evidence,
                             "total": total, "credit": paid, "due": total - paid, "currency": "RUB"}
            case["state"] = "DRAFT"
            reply = (model_reply.strip()
                     if isinstance(model_reply, str) and 2 <= len(model_reply.strip()) <= 600
                     else "Подготовил смету по выбранным работам. Проверьте состав и сумму доплаты.")
    append_message(case_id, case, rev, line, reply, intent)


def append_message(case_id, case, rev, line, reply, intent):
    stamp = now()
    case["last_intent"] = intent
    case["messages"].extend([{"role": "user", "text": line, "at": stamp},
                             {"role": "agent", "text": reply, "at": stamp}])
    update(case_id, rev, case, "message", {"intent": intent})


def receipt_args(contact, draft):
    if re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", contact):
        customer = {"email": contact}
    else:
        digits = re.sub(r"[\s().-]+", "", contact).lstrip("+")
        if len(digits) == 11 and digits.startswith("8"):
            digits = "7" + digits[1:]
        if re.fullmatch(r"[1-9][0-9]{9,14}", digits):
            customer = {"phone": digits}
        else:
            raise Problem("Укажите email или телефон для чека.")
    profile = PROFILE["receipt"]
    remaining_credit = draft["credit"]
    items = []
    for item in draft["items"]:
        applied = min(remaining_credit, item["cents"])
        remaining_credit -= applied
        if applied < item["cents"]:
            items.append({"description": item["name"], "amount": money(item["cents"] - applied),
                          "quantity": 1, "measure": "piece", "vat_code": profile["vat_code"],
                          "payment_subject": "service", "payment_mode": profile["payment_mode"]})
    return {"customer": customer, "items": items, "tax_system_code": profile["tax_system_code"],
            "internet": True}


def checkout_url(payment):
    confirmation = payment.get("confirmation")
    href = payment.get("confirmation_url") or (
        confirmation.get("confirmation_url") if isinstance(confirmation, dict) else None)
    if isinstance(href, str):
        link = urlsplit(href)
        host = link.hostname or ""
        if link.scheme == "https" and (
            host in {"yookassa.ru", "yoomoney.ru"} or host.endswith((".yookassa.ru", ".yoomoney.ru"))
        ):
            return href
    return None


def confirm(case_id, case, rev, data):
    if case["state"] in LOCKED:
        return
    draft = case.get("draft")
    if case["state"] != "DRAFT" or not draft or data.get("draft_id") != draft["id"]:
        raise Problem("Смета устарела. Запросите актуальный расчёт.")
    attempt = uuid4().hex
    args = {"amount": money(draft["due"]),
            "description": f"Ремонт {case_id[:8]} · попытка {attempt[:12]}"}
    client = None
    if MODE == "live":
        try:
            client = MCPClient(TOKEN)
            paid = credit(case_id, case, client)
        except DepositRefundFound as error:
            case["state"] = "REVIEW"
            case["review_reason"] = str(error)
            del case["draft"]
            update(case_id, rev, case, "deposit_refund_review", {"reason": str(error)})
            raise
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            raise Problem("Не удалось проверить диагностику. Повторите подтверждение позже.") from None
        if paid != draft["credit"]:
            raise Problem("Зачёт изменился. Запросите актуальный расчёт.")
        if PROFILE["receipt"]["enabled"]:
            args["receipt"] = receipt_args(field(data, "contact", 150), draft)
        try:
            client.prepare("create_payment", args)
            client.prepare("get_payment", {"id": ""})
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            raise Problem("Не удалось подготовить платёж. Схему MCP и доступ нужно проверить.")
    case["confirmed"] = draft
    if isinstance(data.get("contact"), str) and data["contact"].strip():
        case["contact"] = field(data, "contact", 150)
    case["attempt"] = {"id": attempt, "description": args["description"]}
    case["state"] = "PAYMENT_CREATION_UNKNOWN"
    rev = update(case_id, rev, case, "confirmed_and_reserved", {
        "attempt": case["attempt"], "consent": draft, "confirmed_at": now()})
    if MODE == "mock":
        tool_event(case_id, "create_payment")
        payment = {"id": f"mock-{attempt}", "status": "pending", "amount": args["amount"]}
    else:
        try:
            payment = tool(client, case_id, "create_payment", args)
        except MCPToolError as error:
            case["state"] = "DRAFT"
            case.pop("confirmed", None)
            case.pop("attempt", None)
            update(case_id, rev, case, "create_payment_rejected", {"reason": str(error)})
            raise Problem(str(error)) from None
        except (OSError, ValueError, KeyError, TypeError):
            return
    payment_id = payment.get("id")
    if not isinstance(payment_id, str) or not payment_id:
        return
    case["payment"] = {"id": payment_id, "url": checkout_url(payment)}
    status = payment.get("status")
    if not matches(payment, payment_id, draft["due"]) or status not in {"pending", "succeeded", "canceled"}:
        case["state"] = "REVIEW"
    else:
        case["state"] = "CANCELED" if status == "canceled" else "PENDING"
    update(case_id, rev, case, "payment_saved", {"id": payment_id, "status": status})


def check(case_id, case, rev):
    if case["state"] != "PENDING":
        return
    payment_id = case["payment"]["id"]
    due = case["confirmed"]["due"]
    try:
        if MODE == "mock":
            tool_event(case_id, "get_payment")
            status = "succeeded" if case.get("mock_paid") else "pending"
            payment = {"id": payment_id, "status": status, "amount": money(due)}
        else:
            payment = tool(MCPClient(TOKEN), case_id, "get_payment", {"id": payment_id})
    except (OSError, ValueError, KeyError, TypeError):
        raise Problem("Не удалось проверить платёж. Повторите проверку позже.")
    if not matches(payment, payment_id, due):
        case["state"] = "REVIEW"
    else:
        case["state"] = {"succeeded": "PAID", "pending": "PENDING", "canceled": "CANCELED"}.get(
            str(payment.get("status")), "REVIEW")
        case["payment"]["url"] = checkout_url(payment) or case["payment"]["url"]
    if case["state"] == "PAID":
        case["order"] = {"number": f"Р-{case_id[:8]}", "at": now()}
    update(case_id, rev, case, "payment_checked", {"state": case["state"]})


def view(case_id, case, rev):
    private = {"deposit_id", "shop_id", "review_reason"}
    return {**{k: v for k, v in case.items() if k not in private}, "id": case_id, "rev": rev}


def workshop():
    with closing(connect()) as db:
        rows = db.execute("SELECT id,rev,data FROM cases ORDER BY rowid DESC LIMIT 100").fetchall()
        listings = []
        for row in rows:
            case = json.loads(row["data"])
            events = db.execute("SELECT event,detail FROM audit WHERE case_id=? ORDER BY seq",
                                (row["id"],)).fetchall()
            listing = {k: case[k] for k in ("device", "diagnosis", "state", "mode")}
            listing["clarifying"] = case["state"] == "OPEN" and case.get("last_intent") == "clarify"
            estimate = case.get("confirmed") or case.get("draft") or {}
            listing["due"] = estimate.get("due")
            if case["state"] == "PAID":
                listing.update(order=case["order"], confirmed=case["confirmed"])
            mcp_trace = [e["event"] for e in events
                         if e["event"] in {"get_payment", "get_refunds", "create_payment", "deposit_refund_review"}]
            listing.update(id=row["id"], create_calls=sum(e["event"] == "create_payment" for e in events),
                           attempt=case.get("attempt"), review_reason=case.get("review_reason"),
                           mcp_trace=mcp_trace)
            listings.append(listing)
    return listings


def parse_rub_cents(amount):
    if not isinstance(amount, dict) or amount.get("currency") != "RUB":
        return 0
    value = amount.get("value")
    if not isinstance(value, str):
        return 0
    try:
        return round(float(value) * 100)
    except ValueError:
        return 0


def recent_payments():
    if MODE != "live" or not TOKEN:
        return []
    result = MCPClient(TOKEN).call("get_payments", {"status": "succeeded", "limit": 10})
    found = []
    for item in result.get("items") or []:
        value_cents = parse_rub_cents(item.get("amount"))
        if value_cents > 0 and isinstance(item.get("id"), str):
            found.append({
                "id": item["id"],
                "cents": value_cents,
                "description": item.get("description") or "Платёж ЮKassa",
            })
    return found


def finance_summary():
    if MODE != "live" or not TOKEN:
        with closing(connect()) as db:
            rows = db.execute("SELECT id,data FROM cases ORDER BY rowid DESC LIMIT 50").fetchall()
        payments = []
        total = 0
        for row in rows:
            case = json.loads(row["data"])
            if case.get("state") == "PAID" and case.get("confirmed"):
                due = case["confirmed"]["due"]
                total += due
                payments.append({
                    "id": (case.get("payment") or {}).get("id") or row["id"],
                    "cents": due,
                    "refunded_cents": 0,
                    "refundable_cents": due,
                    "description": f"{case['device']} · {case['order']['number']}",
                    "created_at": case["order"].get("at", ""),
                    "receipt_status": None,
                    "client_contact": case.get("contact"),
                })
        return {"mode": MODE, "payments_cents": total, "refunds_cents": 0, "net_cents": total, "payments": payments}

    with closing(connect()) as db:
        case_rows = db.execute("SELECT data FROM cases ORDER BY rowid DESC LIMIT 100").fetchall()
    contact_by_pay = {}
    for row in case_rows:
        c = json.loads(row["data"])
        cpid = (c.get("payment") or {}).get("id")
        if isinstance(cpid, str) and c.get("contact"):
            contact_by_pay[cpid] = c["contact"]

    mcp = MCPClient(TOKEN)
    pay_res = mcp.call("get_payments", {"status": "succeeded", "limit": 50})
    ref_res = mcp.call("get_refunds", {"limit": 50})
    rec_res = mcp.call("get_receipts", {"limit": 50})

    refunded_by_pay = {}
    refunds_total = 0
    for ref in ref_res.get("items") or []:
        if ref.get("status") in {"succeeded", "pending"}:
            rc = parse_rub_cents(ref.get("amount"))
            refunds_total += rc
            pid = ref.get("payment_id")
            if isinstance(pid, str):
                refunded_by_pay[pid] = refunded_by_pay.get(pid, 0) + rc

    receipt_by_pay = {}
    for rec in rec_res.get("items") or []:
        pid = rec.get("payment_id")
        if isinstance(pid, str) and pid not in receipt_by_pay:
            receipt_by_pay[pid] = rec.get("status")

    payments = []
    payments_total = 0
    for item in pay_res.get("items") or []:
        pid = item.get("id")
        pc = parse_rub_cents(item.get("amount"))
        if pc > 0 and isinstance(pid, str):
            payments_total += pc
            ref_c = refunded_by_pay.get(pid, 0)
            payments.append({
                "id": pid,
                "cents": pc,
                "refunded_cents": ref_c,
                "refundable_cents": max(0, pc - ref_c),
                "description": item.get("description") or "Платёж ЮKassa",
                "created_at": item.get("created_at") or "",
                "receipt_status": receipt_by_pay.get(pid),
                "client_contact": contact_by_pay.get(pid),
            })
    return {
        "mode": MODE,
        "payments_cents": payments_total,
        "refunds_cents": refunds_total,
        "net_cents": max(0, payments_total - refunds_total),
        "payments": payments,
    }


def issue_refund(data):
    if MODE != "live":
        raise Problem("Возвраты через ЮKassa MCP доступны только в live-режиме.")
    payment_id = field(data, "payment_id", 64)
    if len(payment_id) != 36:
        raise Problem("Некорректный ID платежа.")
    refund_cents = cents(data.get("cents"), 1)
    reason = field(data, "reason", 250) or "Возврат по заявке мастерской"
    client = MCPClient(TOKEN)
    payment = client.call("get_payment", {"id": payment_id})
    paid_cents = parse_rub_cents(payment.get("amount"))
    if payment.get("status") != "succeeded" or paid_cents <= 0:
        raise Problem("Платёж не найден или не завершён успешно.")
    refunds = client.call("get_refunds", {"payment_id": payment_id})
    already = sum(
        parse_rub_cents(r.get("amount"))
        for r in (refunds.get("items") or [])
        if r.get("status") in {"succeeded", "pending"}
    )
    if refund_cents > paid_cents - already:
        raise Problem("Сумма возврата превышает доступный остаток по платежу.")
    args = {"payment_id": payment_id, "amount": money(refund_cents), "description": reason}
    if PROFILE["receipt"]["enabled"]:
        contact = field(data, "contact", 150)
        args["receipt"] = receipt_args(contact, {"credit": 0, "items": [{"name": reason[:128], "cents": refund_cents}]})
    client.prepare("create_refund", args)
    return client.call("create_refund", args)


class Handler(BaseHTTPRequestHandler):
    def send(self, value, status=200, kind="application/json; charset=utf-8"):
        payload = value if isinstance(value, bytes) else encode(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'")
        self.end_headers()
        self.wfile.write(payload)

    def valid_host(self):
        return self.headers.get("Host") in {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}

    def do_GET(self):
        if not self.valid_host():
            self.send({"error": "Недопустимый адрес."}, 403)
            return
        path = urlsplit(self.path).path
        if path in {"/", "/workshop"} or re.fullmatch(r"/c/[a-f0-9]{32}", path):
            self.send((ROOT / "index.html").read_bytes(), kind="text/html; charset=utf-8")
        elif path == "/app.js":
            self.send((ROOT / "app.js").read_bytes(), kind="text/javascript; charset=utf-8")
        elif path == "/style.css":
            self.send((ROOT / "style.css").read_bytes(), kind="text/css; charset=utf-8")
        elif path in ASSETS and (ROOT / path[1:]).is_file():
            self.send((ROOT / path[1:]).read_bytes(), kind=ASSETS[path])
        elif path == "/api/profile":
            self.send({"name": PROFILE["name"], "subtitle": PROFILE["subtitle"], "demo": PROFILE["demo"],
                       "catalog": list(catalog().values()),
                       "rules": PROFILE["rules"], "mode": MODE, "ai": bool(AI_KEY),
                       "receipt": MODE == "live" and PROFILE["receipt"]["enabled"]})
        elif path == "/api/workshop":
            self.send(workshop())
        elif path == "/api/payments":
            try:
                self.send(recent_payments())
            except (OSError, ValueError, KeyError, TypeError):
                self.send({"error": "Не удалось получить платежи из ЮKassa."}, 502)
        elif path == "/api/finance":
            try:
                self.send(finance_summary())
            except (OSError, ValueError, KeyError, TypeError):
                self.send({"error": "Не удалось загрузить финансовую сводку ЮKassa."}, 502)
        elif re.fullmatch(r"/api/c/[a-f0-9]{32}", path):
            case_id = path.rsplit("/", 1)[-1]
            try:
                rev, case = read(case_id)
                self.send(view(case_id, case, rev))
            except Problem as error:
                self.send({"error": str(error)}, 404)
        else:
            self.send({"error": "Страница не найдена."}, 404)

    def do_POST(self):
        origin = self.headers.get("Origin")
        if (not self.valid_host() or origin not in {None, f"http://{self.headers.get('Host')}"}
                or self.headers.get_content_type() != "application/json"):
            self.send({"error": "Недопустимый запрос."}, 403)
            return
        try:
            length = int(self.headers.get("Content-Length", 0))
            if not 0 < length <= 32000:
                raise Problem("Недопустимый размер запроса.")
            data = json.loads(self.rfile.read(length))
            if not isinstance(data, dict):
                raise Problem("Ожидается объект JSON.")
            if self.path == "/api/c":
                self.send({"id": create(data)}, 201)
                return
            if self.path == "/api/refund":
                self.send(issue_refund(data))
                return
            route = re.fullmatch(r"/api/c/([a-f0-9]{32})/(message|confirm|check|simulate)", self.path)
            if not route:
                self.send({"error": "Страница не найдена."}, 404)
                return
            case_id, action = route.groups()
            rev, case = read(case_id)
            check_mode(case)
            if action == "message":
                message(case_id, case, rev, data)
            elif action == "confirm":
                confirm(case_id, case, rev, data)
            elif action == "check":
                check(case_id, case, rev)
            elif MODE == "mock" and case["state"] == "PENDING":
                case["mock_paid"] = True
                update(case_id, rev, case, "mock_paid")
            else:
                raise Problem("Имитация доступна только в ожидающем оплаты локальном сценарии.")
            new_rev, updated = read(case_id)
            self.send(view(case_id, updated, new_rev))
        except Problem as error:
            self.send({"error": str(error)}, 409)
        except (ValueError, UnicodeError):
            self.send({"error": "Проверьте данные запроса."}, 400)

    def log_message(self, *_):
        pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    checks = parser.add_mutually_exclusive_group()
    checks.add_argument("--mcp-tools", action="store_true", help="Только MCP initialize и tools/list")
    checks.add_argument("--router-check", action="store_true", help="Проверка Router AI на синтетической реплике")
    args = parser.parse_args()
    if args.mcp_tools:
        if not TOKEN:
            raise SystemExit("Для tools/list укажите YOOKASSA_MCP_TOKEN в .env.")
        try:
            print(encode(MCPClient(TOKEN).schemas))
        except (OSError, ValueError, KeyError, TypeError) as error:
            raise SystemExit(f"Проверка tools/list не прошла ({type(error).__name__}).")
    elif args.router_check:
        if not (AI_KEY and MODEL):
            raise SystemExit("Для проверки укажите ROUTERAI_API_KEY и ROUTERAI_MODEL в .env.")
        try:
            result = classify("Что показала диагностика?",
                              {"device": "Ноутбук", "diagnosis": "Повреждён разъём питания",
                               "rules": "", "items": []}, [], AI_KEY, MODEL)
            if not isinstance(result, dict) or result.get("intent") != "diagnosis":
                raise ValueError("Модель не распознала вопрос о диагностике.")
            print("Router AI: вопрос о диагностике распознан.")
        except (OSError, ValueError, TypeError, IndexError, KeyError) as error:
            raise SystemExit(f"Проверка Router AI не прошла ({type(error).__name__}).")
    else:
        if MODE not in {"mock", "live"} or (MODE == "live" and not (TOKEN and SHOP.isdigit())):
            raise SystemExit("Для live нужны YOOKASSA_MCP_TOKEN и числовой YOOKASSA_SHOP_ID.")
        if AI_KEY and not MODEL:
            raise SystemExit("Для ROUTERAI_API_KEY укажите ROUTERAI_MODEL.")
        init()
        print(f"http://127.0.0.1:{PORT} · ЮKassa: {MODE}", flush=True)
        ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
