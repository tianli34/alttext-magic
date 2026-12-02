"""
把另一个 WorkBuddy 账号的会话「复制」到当前账号。

原理：
- 会话正文 = ~/.workbuddy/projects/<项目slug>/<sessionId>.jsonl（不带账号属性，全机共享）
- 会话归属 = workbuddy.db 的 sessions.user_id
所以复制 = 新建一行（新 UUID + 当前 user_id）+ 复制一份转录文件并把文件内的旧 UUID 替换成新 UUID。

用法：
  python import_sessions.py          # 空跑，只打印计划
  python import_sessions.py --apply  # 真正执行
"""

import glob
import os
import shutil
import sqlite3
import sys
import uuid

DB = r"C:/Users/LiSama!/.workbuddy/workbuddy.db"
PROJECTS = r"C:/Users/LiSama!/.workbuddy/projects"
SRC_PREFIX = "04cc900b"      # 来源账号
CUR_PREFIX = "775e6bbe"      # 当前账号
APPLY = "--apply" in sys.argv


def find_files(old_id):
    """定位某个会话的全部磁盘文件。"""
    hits = glob.glob(os.path.join(PROJECTS, "*", old_id + ".jsonl"))
    out = {"jsonl": hits[0] if hits else None, "rollback": None, "dir": None}
    if out["jsonl"]:
        slug = os.path.dirname(out["jsonl"])
        rb = os.path.join(slug, old_id + ".file-rollback.ndjson")
        if os.path.exists(rb):
            out["rollback"] = rb
        d = os.path.join(slug, old_id)
        if os.path.isdir(d):
            out["dir"] = d
    return out


def copy_with_replace(src, dst, old_id, new_id):
    """复制文件，同时把内容里的旧 UUID 换成新 UUID。"""
    raw = open(src, "rb").read()
    n = raw.count(old_id.encode()) + raw.count(old_id.upper().encode())
    if n:
        raw = raw.replace(old_id.encode(), new_id.encode())
        raw = raw.replace(old_id.upper().encode(), new_id.upper().encode())
    with open(dst, "wb") as f:
        f.write(raw)
    return n


def main():
    con = sqlite3.connect(DB, timeout=30)
    cur = con.cursor()
    cols = [c[1] for c in cur.execute('PRAGMA table_info("sessions")').fetchall()]
    cur_uid = cur.execute(
        "select user_id from sessions where user_id like ? limit 1", (CUR_PREFIX + "%",)
    ).fetchone()[0]
    rows = cur.execute(
        "select * from sessions where user_id like ? order by created_at", (SRC_PREFIX + "%",)
    ).fetchall()
    i_id, i_uid, i_cwd, i_title, i_ctitle = (
        cols.index("id"), cols.index("user_id"), cols.index("cwd"),
        cols.index("title"), cols.index("custom_title"),
    )

    print(f"当前账号: {cur_uid}")
    print(f"待复制会话: {len(rows)} 条\n")

    mapping = []
    for r in rows:
        old_id = r[i_id]
        files = find_files(old_id)
        title = r[i_ctitle] or r[i_title] or ""
        n = 0
        if files["jsonl"]:
            raw = open(files["jsonl"], "rb").read()
            n = raw.count(old_id.encode()) + raw.count(old_id.upper().encode())
        size = os.path.getsize(files["jsonl"]) if files["jsonl"] else 0
        print(f"- {old_id[:8]}  {title[:38]:40} jsonl={size/1024:.0f}KB 内嵌uuid={n}")
        if not files["jsonl"]:
            print(f"    !! 找不到转录文件，跳过")
            continue
        mapping.append((r, old_id, files))

    if not APPLY:
        print("\n[空跑] 未做任何改动。加 --apply 执行。")
        con.close()
        return

    print("\n[执行] 开始复制")
    new_ids = []
    for r, old_id, files in mapping:
        new_id = str(uuid.uuid4())
        slug = os.path.dirname(files["jsonl"])
        copy_with_replace(files["jsonl"], os.path.join(slug, new_id + ".jsonl"), old_id, new_id)
        if files["rollback"]:
            copy_with_replace(
                files["rollback"], os.path.join(slug, new_id + ".file-rollback.ndjson"), old_id, new_id
            )
        if files["dir"]:
            shutil.copytree(files["dir"], os.path.join(slug, new_id), dirs_exist_ok=True)

        new_row = list(r)
        new_row[i_id] = new_id
        new_row[i_uid] = cur_uid
        placeholders = ",".join("?" * len(cols))
        cur.execute(
            f'insert into "sessions" ({",".join(chr(34)+c+chr(34) for c in cols)}) values ({placeholders})',
            new_row,
        )
        # session_usage 一并复制（按 session_id 关联）
        u = cur.execute("select * from session_usage where session_id=?", (old_id,)).fetchall()
        if u:
            ucols = [c[1] for c in cur.execute('PRAGMA table_info("session_usage")').fetchall()]
            for ur in u:
                nur = list(ur)
                nur[ucols.index("session_id")] = new_id
                cur.execute(
                    f'insert into "session_usage" ({",".join(chr(34)+c+chr(34) for c in ucols)}) '
                    f'values ({",".join("?" * len(ucols))})',
                    nur,
                )
        new_ids.append((old_id, new_id))
        print(f"  {old_id[:8]} -> {new_id[:8]}  ok")

    con.commit()
    total = cur.execute("select count(*) from sessions where user_id like ?", (CUR_PREFIX + "%",)).fetchone()[0]
    con.close()
    print(f"\n完成。当前账号会话数 = {total}")
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "import_sessions.mapping.txt"), "w") as f:
        for a, b in new_ids:
            f.write(f"{a}\t{b}\n")


if __name__ == "__main__":
    main()
