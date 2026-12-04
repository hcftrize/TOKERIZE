"""
RIZEBY hidden command: /talktokerize

Lets ONE person (the owner) make the bot speak in the public TOKERIZE group.
File location in repo: rizeby-bot/commands/talk.py

Usage (private chat with the bot only):
    /talktokerize hello            -> posts in topic 1 (General, default)
    /talktokerize 2 hello          -> posts in topic 2
    /talktokerize 3429 hello       -> posts in topic 3429
    /talktokerize 2 reply 123 hi   -> posts in topic 2 as a reply to message 123
    /talktokerize reply 123 hi     -> reply to message 123 (topic of that message)
    /talktokerize id               -> shows your numeric Telegram id

Media: send a photo / video / GIF / file / audio / voice to the bot and put the
command in its CAPTION (same syntax: "/talktokerize 2 reply 123 my caption").
The caption can be empty ("/talktokerize 2" alone = media without caption).

Everyone else: the bot stays completely silent (the command "does not exist").
Not in /help, not in the command menu.

Env (optional):
    TALK_USER_ID  numeric Telegram id of the owner. If set, it is checked INSTEAD
                  of the username (a username can be re-assigned, an id cannot).
    TALK_CHAT     target chat, default "@TOKERIZE".
"""
import json
import os
import re

import httpx

TELEGRAM_TOKEN = os.environ.get("TELEGRAM_TOKEN", "")
TG_API = f"https://api.telegram.org/bot{TELEGRAM_TOKEN}"

TALK_CHAT = os.environ.get("TALK_CHAT", "@TOKERIZE")
TALK_USERNAME = "sannlagom"                       # without the @, lowercase
TALK_USER_ID = os.environ.get("TALK_USER_ID", "").strip()
GROUP_LINK = "https://t.me/TOKERIZE"
DEFAULT_TOPIC = 1                                  # topic 1 = General

_CMD_RE = re.compile(r"^/talktokerize(?:@\w+)?(?:\s+|$)", re.IGNORECASE)
_TOPIC_RE = re.compile(r"(\d+)(?:\s+|$)")
_REPLY_RE = re.compile(r"reply\s+(\d+)(?:\s+|$)", re.IGNORECASE)

USAGE = (
    "/talktokerize text\n"
    "/talktokerize 2 text\n"
    "/talktokerize 2 reply 123 text\n"
    "/talktokerize id"
)


def _len16(s: str) -> int:
    """Telegram entity offsets are counted in UTF-16 code units."""
    return len(s.encode("utf-16-le")) // 2


def parse_talk(raw: str):
    """Pure parser. Returns None if raw is not a /talktokerize command, else
    {"topic": int, "reply": int|None, "text": str, "consumed": int}
    where `consumed` = number of characters of raw that are NOT the message."""
    m = _CMD_RE.match(raw)
    if not m:
        return None
    consumed = m.end()
    rest = raw[consumed:]

    topic = None
    mt = _TOPIC_RE.match(rest)
    if mt:
        topic = int(mt.group(1))
        consumed += mt.end()
        rest = rest[mt.end():]

    reply = None
    mr = _REPLY_RE.match(rest)
    if mr:
        reply = int(mr.group(1))
        consumed += mr.end()
        rest = rest[mr.end():]

    return {
        "topic": topic if topic is not None else DEFAULT_TOPIC,
        "reply": reply,
        "text": rest.rstrip(),
        "consumed": consumed,
    }


def _shift_entities(entities, cut16: int, text: str):
    """Keep bold/italic/links/etc. typed by the owner: drop entities that lie in
    the stripped command prefix, shift the others to the new start."""
    limit = _len16(text)
    out = []
    for e in entities or []:
        off = e.get("offset", 0)
        if off < cut16:
            continue
        new = dict(e)
        new["offset"] = off - cut16
        if new["offset"] + new.get("length", 0) > limit:
            continue
        out.append(new)
    return out


def _media(msg: dict):
    """(send method, payload key, file_id) for the media attached to msg, or None.
    Media is re-sent by file_id, so nothing is downloaded and no trace of the
    private chat is left."""
    if msg.get("photo"):
        return "sendPhoto", "photo", msg["photo"][-1]["file_id"]      # largest size
    for field, method in (("animation", "sendAnimation"), ("video", "sendVideo"),
                          ("document", "sendDocument"), ("audio", "sendAudio"),
                          ("voice", "sendVoice")):
        if msg.get(field):
            return method, field, msg[field]["file_id"]
    return None


def _authorized(msg: dict) -> bool:
    if (msg.get("chat") or {}).get("type") != "private":
        return False
    user = msg.get("from") or {}
    if TALK_USER_ID:
        return str(user.get("id")) == TALK_USER_ID
    return (user.get("username") or "").lower() == TALK_USERNAME


async def _tg(method: str, payload: dict) -> dict:
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            r = await client.post(f"{TG_API}/{method}", json=payload)
            return r.json()
    except Exception as e:
        return {"ok": False, "description": f"{type(e).__name__}: {e}"}


async def _say_to_owner(chat_id: int, text: str) -> None:
    await _tg("sendMessage", {"chat_id": chat_id, "text": text,
                              "disable_web_page_preview": True})


async def handle_talk_update(body: dict) -> bool:
    """Call this first in the webhook. Returns True if the update was a
    /talktokerize command (handled or deliberately ignored), False otherwise."""
    msg = body.get("message") or body.get("edited_message")
    if not msg:
        return False
    media = _media(msg)
    raw = msg.get("text") or msg.get("caption") or ""     # caption when media is attached
    parsed = parse_talk(raw)
    if parsed is None:
        return False

    # Edited messages never re-send; strangers / groups get total silence.
    if "message" not in body or not _authorized(msg):
        return True

    chat_id = msg["chat"]["id"]
    rest = raw[parsed["consumed"]:].strip().lower()

    if not media and rest == "id" and parsed["topic"] == DEFAULT_TOPIC and parsed["reply"] is None \
            and not re.match(_CMD_RE.pattern + r"\d", raw):
        await _say_to_owner(chat_id, f"Your Telegram id: {msg['from']['id']}")
        return True

    if not parsed["text"] and not media:
        await _say_to_owner(chat_id, USAGE)
        return True

    text = parsed["text"]
    payload = {"chat_id": TALK_CHAT}
    if media:
        method, key, file_id = media
        payload[key] = file_id
        if text:
            payload["caption"] = text
    else:
        method = "sendMessage"
        payload["text"] = text
    thread = parsed["topic"] if parsed["topic"] != DEFAULT_TOPIC else None
    if thread:
        payload["message_thread_id"] = thread
    if parsed["reply"]:
        payload["reply_parameters"] = {"message_id": parsed["reply"]}
    src_ents = msg.get("caption_entities") if media else msg.get("entities")
    ents = _shift_entities(src_ents, _len16(raw[:parsed["consumed"]]), text)
    if ents:
        payload["caption_entities" if media else "entities"] = ents

    data = await _tg(method, payload)
    if data.get("ok"):
        mid = data["result"]["message_id"]
        link = f"{GROUP_LINK}/{thread}/{mid}" if thread else f"{GROUP_LINK}/{mid}"
        await _say_to_owner(chat_id, f"✅ Sent\n{link}")
    else:
        await _say_to_owner(chat_id, f"❌ Telegram refused: {data.get('description', 'unknown error')}")
    return True
