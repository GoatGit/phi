"""Compare paired workflow trials. Use --template for an empty JSONL worksheet."""
import argparse
from decimal import Decimal
from fractions import Fraction
import json
import math
from pathlib import Path
import statistics
import sys

# 每题绑定可复核的验收条件。两方共享起始项目与目标，允许用各自的原生工作流。
CASES = {
    "frontend": {
        "narrow-button": "保存按钮在 390px 宽时填满容器，宽屏最大宽度 360px，点击仍能保存。",
        "long-title": "200 字符无空格标题在 390px 不撑宽页面，键盘可查看全文。",
        "modal-focus": "打开弹窗后焦点进入弹窗，Tab 不逃逸，Esc 关闭后回到触发按钮。",
        "async-error": "模拟保存失败保留草稿，重试成功后只写入一次。",
        "dark-mode": "暗色主题刷新后保留，切回系统时跟随系统明暗变化。",
    },
    "refactor": {
        "deduplicate": "把两个入口的资源去重逻辑提取为纯函数，按 ID 保留首项和输入顺序，不改原数组。",
        "cursor": "把日志读取改为字节游标分页，跨页 UTF-8 拼接无乱码，负数和越界游标明确报错。",
        "retry": "提取请求重试策略，超时最多重试两次，取消或参数错误零重试。",
        "money": "统一按十进制定点数汇总费用，未知价格保持未知，微额费用不显示为免费。",
        "config": "分离配置读取和校验，旧版缺省字段兼容，非法输入不覆盖已有文件。",
    },
    "ci-recovery": {
        "timezone": "修复月末日期测试，在 UTC 和 Asia/Shanghai 都通过，不跳过断言。",
        "order": "修复测试之间的共享状态污染，正序和倒序各跑三轮都通过。",
        "flaky-timeout": "消除轮询测试的固定等待依赖，连续运行 30 次通过，不增加超时上限。",
        "old-approval": "新提交不能沿用旧批准记录，检查失败时禁止交付，当前提交批准且检查通过后放行。",
        "duplicate-event": "同一事件并发重放 100 次只创建一张卡，修正一条无效事件后可成功重投。",
    },
    "handoff": {
        "disconnect": "启动长任务，关闭客户端 30 分钟，重连后只运行一次且完整恢复日志。",
        "two-projects": "两个项目同时执行同名任务，重开后各自恢复正确的运行 ID 和输出。",
        "cancel": "在第二个客户端取消运行中任务，两个客户端都收到终态，重复取消无额外副作用。",
        "wake": "锁屏后任务失败，60 秒内看到无正文通知，通过受信连接打开对应任务。",
        "revoke": "撤销设备配对并同步成功后，旧设备不能读取任务，后续通知零送达。",
    },
}
SCENARIOS = tuple(CASES)
SIDES = ("baseline", "candidate")
CONTEXT = ("commit", "model", "environment", "budget")
METRICS = ("passed", "critical", "seconds", "costUsd", "interventions", "rework")


def template():
    for scenario in SCENARIOS:
        for index, (task, acceptance) in enumerate(CASES[scenario].items()):
            for repeat in range(1, 4):
                for side in SIDES[::(-1 if (index + repeat) % 2 else 1)]:
                    yield dict(scenario=scenario, task=task, acceptance=acceptance, repeat=repeat,
                               side=side, **dict.fromkeys(CONTEXT + METRICS))


def cost_per_pass(rows):
    passed = sum(row["passed"] for row in rows)
    if not passed or any(row["costUsd"] is None for row in rows):
        return None
    # Keep decimal prices exact through division and the 15% threshold check.
    return sum(Fraction(str(row["costUsd"])) for row in rows) / passed


def summary(rows, *, exact=False):
    price = cost_per_pass(rows)
    times = sorted(row["seconds"] for row in rows)
    passed = sum(row["passed"] for row in rows)
    return dict(attempts=len(rows), passed=passed, passRate=passed / len(rows),
                critical=sum(row["critical"] for row in rows),
                medianSeconds=statistics.median(times),
                p95Seconds=times[math.ceil(0.95 * len(times)) - 1],
                costPerPass=price if exact or price is None else float(price),
                interventions=sum(r["interventions"] for r in rows),
                rework=sum(r["rework"] for r in rows))


def compare(rows):
    pairs = {}
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError("expected JSON objects")
        scenario, task, repeat, side = (row[k] for k in ("scenario", "task", "repeat", "side"))
        if scenario not in SCENARIOS or side not in SIDES or type(repeat) is not int or repeat not in (1, 2, 3):
            raise ValueError("invalid scenario, side or repeat")
        if not isinstance(task, str):
            raise ValueError("invalid task")
        if task in CASES[scenario] and row.get("acceptance") != CASES[scenario][task]:
            raise ValueError("fixed acceptance criteria changed")
        if not all(isinstance(v, str) and v.strip() for v in [task, *(row[k] for k in CONTEXT)]):
            raise ValueError("supply task, commit, model, environment and budget as strings")
        if any(type(row[k]) is not bool for k in ("passed", "critical")):
            raise ValueError("review outcome and critical incidents must be recorded")
        for field in ("seconds", "costUsd", "interventions", "rework"):
            value = row[field]
            if field == "costUsd" and value is None:
                continue
            if field == "costUsd" and isinstance(value, Decimal):
                if not value.is_finite() or value < 0 or not -324 <= value.adjusted() <= 308:
                    raise ValueError("invalid costUsd")
                continue
            if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
                raise ValueError("invalid " + field)
            if field in ("interventions", "rework") and type(value) is not int:
                raise ValueError("counts must be integers")
        pair = pairs.setdefault((scenario, task, repeat), {})
        if side in pair:
            raise ValueError("duplicate trial")
        pair[side] = row
    report = {}
    for scenario in SCENARIOS:
        tasks = {key[1] for key in pairs if key[0] == scenario}
        if tasks.intersection(CASES[scenario]) and not tasks.issuperset(CASES[scenario]):
            raise ValueError("missing standard task")
        if len(tasks) < 5:
            raise ValueError("need five tasks per scenario")
        groups = {side: [] for side in SIDES}
        for task in sorted(tasks):
            for repeat in (1, 2, 3):
                pair = pairs.get((scenario, task, repeat), {})
                if len(pair) != 2 or any(pair["baseline"][k] != pair["candidate"][k] for k in CONTEXT):
                    raise ValueError("missing trial or mismatched context")
                if pair["baseline"].get("acceptance") != pair["candidate"].get("acceptance"):
                    raise ValueError("mismatched acceptance criteria")
                for side in SIDES:
                    groups[side].append(pair[side])
        a, b = [summary(groups[side], exact=True) for side in SIDES]
        baseline, candidate = a["costPerPass"], b["costPerPass"]
        a["costPerPass"] = float(baseline) if baseline is not None else None
        b["costPerPass"] = float(candidate) if candidate is not None else None
        saving = None
        if baseline and candidate is not None:
            saving = 1 - candidate / baseline
        wins = sum(1 for (name, _, _), pair in pairs.items()
                   if name == scenario and all(r["passed"] for r in pair.values())
                   and pair["candidate"]["seconds"] < pair["baseline"]["seconds"])
        report[scenario] = dict(baseline=a, candidate=b, savings=float(saving) if saving is not None else None,
                                fasterPairedPasses=wins, fixedTaskSet=tasks == set(CASES[scenario]),
                                costTargetMet=bool(tasks == set(CASES[scenario])
                                                   and b["critical"] == 0 and b["passed"] >= a["passed"]
                                                   and saving is not None and saving >= Fraction(15, 100)))
    return report


def read_trial(line):
    row = json.loads(line, parse_float=Decimal)
    if isinstance(row, dict) and isinstance(row.get("seconds"), Decimal):
        row["seconds"] = float(row["seconds"])
    return row


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--template", action="store_true")
    source.add_argument("--input", type=Path)
    args = parser.parse_args()
    if args.template:
        for item in template():
            print(json.dumps(item, ensure_ascii=False))
    else:
        try:
            with args.input.open(encoding="utf-8") as file:
                print(json.dumps(compare(read_trial(line) for line in file), indent=2, allow_nan=False))
        except (ValueError, KeyError, OSError, OverflowError) as error:
            sys.exit(f"Invalid trials: {error}")
