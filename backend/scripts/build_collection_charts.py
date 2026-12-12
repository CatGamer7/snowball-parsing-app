"""Build presentation figures from recorded SNO-27 JSON (no new measurements)."""
import argparse
import csv
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import statistics

REPORTS = {
    "baseline": "SNO-27-load-baseline-2026-12-05.json",
    "extended": "SNO-27-load-extended-2026-12-05.json",
    "1000": "SNO-27-load-text-1000-2026-12-05.json",
    "4000": "SNO-27-load-text-4000-2026-12-05.json",
}


def main():
    root = Path(__file__).resolve().parents[2]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--results", type=Path, default=root / "docs/qa/results")
    parser.add_argument("--output", type=Path, default=root / "docs/qa/figures")
    args = parser.parse_args()
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    loaded = {key: json.loads((args.results / name).read_text(encoding="utf-8")) for key, name in REPORTS.items()}
    for name, report in loaded.items():
        if not report.get("completed") or report.get("exit_code") != 0:
            raise ValueError("Source report is not successful: " + name)
        if not all(row["outcome"] == "passed" and all(row["checks"].values()) for row in report["runs"]):
            raise ValueError("Source report contains unsuccessful checks: " + name)
        if report["environment"]["device"] != "cpu":
            raise ValueError("Expected the recorded CPU series")
    args.output.mkdir(parents=True, exist_ok=True)
    plt.rcParams.update({"font.family": "DejaVu Sans", "font.size": 11,
                         "axes.spines.top": False, "axes.spines.right": False,
                         "axes.titlesize": 17, "axes.labelsize": 12,
                         "svg.fonttype": "none"})
    footer = "Замеры 05.12.2026 · CPU · GLiNER multi v2.1 · контролируемые тексты и ответы VK"

    def figure(title, ylabel, note):
        fig, axis = plt.subplots(figsize=(10, 6))
        fig.subplots_adjust(left=.11, right=.97, bottom=.24, top=.87)
        axis.set_title(title, pad=16)
        axis.set_ylabel(ylabel)
        axis.set_axisbelow(True)
        axis.grid(axis="y", alpha=.22)
        fig.text(.11, .09, footer, fontsize=8.5, color="#555555")
        fig.text(.11, .045, note, fontsize=8.5, color="#555555")
        return fig, axis

    def save(fig, name):
        for extension in ("png", "svg"):
            fig.savefig(args.output / f"{name}.{extension}", dpi=200, facecolor="white")
        plt.close(fig)

    def values(rows):
        numbers = [row["wall_seconds"] for row in rows]
        median = statistics.median(numbers)
        return median, median - min(numbers), max(numbers) - median

    extended = loaded["extended"]
    counts = [10, 50, 100]
    by_count = [[r for r in extended["runs"] if r["kind"] == "inference_load" and r["seed_posts"] == n] for n in counts]
    if any(len(rows) != 3 for rows in by_count):
        raise ValueError("Expected three repeats at each count")
    medians, lower, upper = zip(*(values(rows) for rows in by_count))
    fig, axis = figure("Время обработки: 10, 50 и 100 текстов", "Время задания, с",
                       "Текст 320 символов; 3 повтора. Линия — медиана; интервалы — минимум–максимум.")
    axis.errorbar(counts, medians, yerr=[lower, upper], fmt="o-", color="#2367a1", capsize=5, lw=2, label="Медиана и диапазон")
    for n, rows in zip(counts, by_count):
        axis.scatter([n] * len(rows), [r["wall_seconds"] for r in rows], s=24, color="#575757", alpha=.65)
    axis.set_xlabel("Настоящих вызовов NER за задание")
    axis.set_xticks(counts)
    axis.set_xlim(0, 110)
    axis.set_ylim(bottom=0, top=max(medians) * 1.25)
    for n, median in zip(counts, medians):
        axis.annotate(f"{median:.3f}".replace(".", ","), (n, median), xytext=(0, 12), textcoords="offset points", ha="center")
    axis.legend(loc="upper left", frameon=False)
    save(fig, "SNO-27-time-by-count")

    by_length = [by_count[0], loaded["1000"]["runs"], loaded["4000"]["runs"]]
    for rows in by_length:
        if len(rows) != 3 or any(r["real_ner_completed"] != 10 for r in rows):
            raise ValueError("Expected three repeats with ten real NER calls")
    medians, lower, upper = zip(*(values(rows) for rows in by_length))
    fig, axis = figure("Влияние длины входного текста", "Время задания, с",
                       "10 текстов; 3 повтора. Длина входа не подтверждает отсутствие усечения внутри модели.")
    positions = [0, 1, 2]
    axis.bar(positions, medians, color="#2367a1", width=.55, yerr=[lower, upper], capsize=5)
    axis.set_xticks(positions, ["320", "1000", "4000"])
    axis.set_xlabel("Символов в тексте, переданном extractor")
    axis.set_ylim(0, max(medians[i] + upper[i] for i in positions) * 1.25)
    for i, median in enumerate(medians):
        axis.text(i, median + upper[i] + .25, f"{median:.3f}".replace(".", ","), ha="center")
    save(fig, "SNO-27-time-by-length")

    cold = [extended["warmup"]["working_set_sampled_peak_mib"],
            loaded["1000"]["warmup"]["working_set_sampled_peak_mib"],
            loaded["4000"]["warmup"]["working_set_sampled_peak_mib"]]
    warm = [max(r["working_set_sampled_peak_mib"] for r in rows) for rows in by_length]
    fig, axis = figure("Память процесса: загрузка и прогретая модель", "Рабочий набор процесса, МиБ",
                       "Наблюдаемый максимум, опрос 0,1 с. Это не гарантированный верхний предел памяти.")
    axis.bar([p - .19 for p in positions], cold, width=.36, color="#b47b34", label="Загрузка + первый инференс")
    axis.bar([p + .19 for p in positions], warm, width=.36, color="#2367a1", label="10 текстов: максимум из 3 повторов")
    axis.set_xticks(positions, ["320", "1000", "4000"])
    axis.set_xlabel("Символов во входном тексте")
    axis.set_ylim(0, 4400)
    axis.legend(loc="upper left", frameon=False, fontsize=9)
    for i in positions:
        axis.text(i - .19, cold[i] + 50, f"{cold[i]:.0f}", ha="center", fontsize=10)
        axis.text(i + .19, warm[i] + 50, f"{warm[i]:.0f}", ha="center", fontsize=10)
    save(fig, "SNO-27-memory-by-length")

    from matplotlib.patches import FancyBboxPatch, FancyArrowPatch
    from matplotlib.path import Path as MplPath
    fig, axis = plt.subplots(figsize=(10, 7))
    fig.subplots_adjust(left=.06, right=.98, bottom=.15, top=.89)
    axis.set_xlim(-.10, 1.04)
    axis.set_ylim(0, 1)
    axis.axis("off")
    axis.set_title("Сборщик: основные переходы состояний backend", pad=16)
    states = {
        "queued": (.5, .90, "В очереди", "#edf3f8"),
        "running": (.5, .66, "Выполняется", "#dcecf8"),
        "paused": (.15, .66, "Пауза", "#fff0ce"),
        "stopping": (.15, .34, "Останавливается", "#fff0ce"),
        "stopped": (.15, .10, "Остановлен", "#f7e8c6"),
        "completed": (.5, .34, "Завершён", "#dff1e5"),
        "failed": (.85, .34, "Ошибка", "#f8e0df"),
    }
    for name, (x, y, label, color) in states.items():
        axis.add_patch(FancyBboxPatch((x-.11,y-.05),.22,.10,
            boxstyle="round,pad=0.012",facecolor=color,edgecolor="#60768b",lw=1.3))
        axis.text(x,y,name+"\n"+label,ha="center",va="center",fontsize=11)
    def arrow(start, end, label, position):
        axis.add_patch(FancyArrowPatch(start,end,arrowstyle="-|>",mutation_scale=13,lw=1.4,color="#435e76"))
        axis.text(*position,label,fontsize=9.5,ha="center",va="center",bbox={"facecolor":"white","edgecolor":"none","pad":1})
    arrow((.5,.838),(.5,.722),"старт",(.55,.78))
    arrow((.378,.687),(.272,.687),"pause",(.325,.745))
    arrow((.272,.633),(.378,.633),"resume",(.325,.58))
    arrow((.15,.598),(.15,.402),"stop",(.105,.50))
    arrow((.41,.598),(.22,.402),"stop",(.29,.49))
    arrow((.5,.598),(.5,.402),"завершение",(.58,.50))
    arrow((.59,.598),(.79,.402),"ошибка",(.80,.52))
    arrow((.15,.278),(.15,.162),"checkpoint",(.22,.22))
    route=MplPath([(.378,.90),(-.006,.90),(-.006,.34),(.028,.34)],
                  [MplPath.MOVETO,MplPath.LINETO,MplPath.LINETO,MplPath.LINETO])
    axis.add_patch(FancyArrowPatch(path=route,arrowstyle="-|>",mutation_scale=13,lw=1.3,color="#667d8f"))
    axis.text(-.055,.62,"stop до старта",rotation=90,ha="center",va="center",fontsize=9.5)
    fig.text(.08,.075,"SNO-33 / fc3c2ee. Основные пути; повторы команд и отдельные ошибки текущей операции не показаны.",fontsize=8.5,color="#555555")
    fig.text(.08,.035,"Пауза/остановка применяются на checkpoint. Кнопки управления во frontend пока не подключены.",fontsize=8.5,color="#555555")
    save(fig,"SNO-27-backend-states")

    with (args.output / "SNO-27-load-summary.csv").open("w", encoding="utf-8-sig", newline="") as stream:
        writer = csv.writer(stream, delimiter=";")
        writer.writerow(["Режим", "Начальных постов", "NER-вызовов за прогон", "Символов", "Повторов", "Мин. время, с", "Медиана, с", "Макс. время, с", "Макс. рабочий набор, МиБ", "Итоговых записей"])
        groups = [("10 текстов", by_count[0]), ("50 текстов", by_count[1]), ("100 текстов", by_count[2]),
                  ("Лимит 5000", [r for r in extended["runs"] if r["kind"] == "record_limit"]),
                  ("1000 символов", by_length[1]), ("4000 символов", by_length[2])]
        for title, rows in groups:
            times = [r["wall_seconds"] for r in rows]
            writer.writerow([title, rows[0]["seed_posts"], rows[0]["real_ner_completed"], rows[0]["text_characters"], len(rows),
                             *[f"{n:.3f}".replace(".", ",") for n in (min(times), statistics.median(times), max(times))],
                             f"{max(r['working_set_sampled_peak_mib'] for r in rows):.2f}".replace(".", ","), rows[0]["records_count"]])
    metadata = {"generated_at": datetime.now(timezone.utc).isoformat(), "measurement_date": "2026-12-05",
                "note": "Historical measurements before SNO-33, not a new benchmark of fc3c2ee.",
                "diagram_basis": "Backend SNO-33/fc3c2ee; main paths only; repeats and some in-flight error paths omitted.",
                "inputs": {name: {"file": REPORTS[name], "sha256": hashlib.sha256((args.results / REPORTS[name]).read_bytes()).hexdigest(),
                                  "git_head": report["environment"]["git_head"], "source_sha256": report["environment"]["source_sha256"]}
                           for name, report in loaded.items()}}
    (args.output / "SNO-27-figure-sources.json").write_text(json.dumps(metadata, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    readme = """# Графики SNO-27 для презентации

Измерения от **05.12.2026**, CPU, настоящая GLiNER multi v2.1, контролируемые
тексты и ответы VK. Это исторические результаты до SNO-33, а не новый замер fc3c2ee.
В JSON источников сохранены версии и хеши исходных данных.

- `SNO-27-time-by-count.png/.svg`: 10/50/100 настоящих инференсов, тексты 320 символов.
- `SNO-27-time-by-length.png/.svg`: 10 текстов длиной 320/1000/4000 символов.
- `SNO-27-memory-by-length.png/.svg`: наблюдаемый рабочий набор всего процесса.
- `SNO-27-backend-states.png/.svg`: основные переходы backend SNO-33 (fc3c2ee); схема не объявляет frontend готовым.
- `SNO-27-load-summary.csv`: таблица, UTF-8 с BOM, разделитель «;», десятичная запятая.

Времена — медианы трёх повторов; интервалы показывают минимум–максимум, не 95% CI.
Память загрузки включает первый инференс; для прогретой модели взят максимум
из трёх заданий по 10 текстов. Опрос памяти через 0,1 с мог пропустить короткие пики.
Начальная подготовка текстов и финальное чтение хранилища не входят во время задания.
4000 символов на входе не гарантируют обработку всех токенов внутри GLiNER.
Предел 5000 записей проверен отдельно с NER-выборкой из 10 текстов; это не 5000 инференсов.

Для повторного построения используется `backend/scripts/build_collection_charts.py`
и Python с установленным matplotlib. Скрипт не запускает NER и не обращается к VK.
PNG подходят для вставки в слайды; SVG — векторные версии.
"""
    (args.output / "README.md").write_text(readme, encoding="utf-8")
    print("Created 3 charts + 1 state diagram (PNG/SVG), CSV table, provenance JSON and README:", args.output)


if __name__ == "__main__":
    main()
