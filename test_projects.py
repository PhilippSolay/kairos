"""Projects belong to a company.

A Project is a task's `group` — it has no registry of its own. It belongs to
the company of the Categories its tasks are filed under, so a task filed under
a Project but no Category still lands in the right company (card, colour,
filters, stats, calendar). No server boot.  Run:  python3 -m unittest -v test_projects
"""
import json
import os
import shutil
import tempfile
import unittest
from datetime import date

# kiros_web reads KIROS_DATA at import (it builds DATA/USERS_DIR and a Store), so
# point it at a throwaway dir BEFORE importing the module.
_TMP = tempfile.mkdtemp(prefix="kiros-projects-")
os.environ["KIROS_DATA"] = _TMP

import kiros  # noqa: E402
import kiros_web as web  # noqa: E402

TODAY = date(2026, 12, 2)

BOARD = """# KIROS

## 🏢 Companies
- Atmosa
- Studio Solay

## 🎯 Fronts
### Atmosa
- [AT-CON] Consulting · importance:4 · surface:Atmosa
- [AT-SRC] Sourcing · importance:4 · surface:Atmosa
### Studio Solay
- [SS-APPS] Apps · importance:3 · surface:Studio Solay

## 🔥 Active set
- [ ] (AT-CON) Layout · group:Villa Shlomo
- [ ] (AT-SRC) Order tiles · group:Villa Shlomo
- [ ] Call the architect · due:2026-12-05 · group:villa shlomo
- [ ] (SS-APPS) Build v1 · group:Kiros
- [ ] (AT-SRC) Sauna cert · group:Kiros
- [ ] Kiros onboarding copy · group:Kiros
- [ ] Loose end · group:Someday
- [ ] Plain task

## 🏁 Done
- [x] (SS-APPS) Ship beta · group:Ghost
- [x] Ghost retro · group:Ghost
"""


def find(board, title):
    return next(t for ts in board.sections.values() for t in ts if t.title == title)


class ProjectBelongsToCompany(unittest.TestCase):
    def setUp(self):
        self.board = kiros.parse_board(BOARD)

    def company(self, title):
        return kiros.task_company(self.board, find(self.board, title))

    def test_project_belongs_to_the_company_of_its_categorized_tasks(self):
        self.assertEqual(kiros.project_company(self.board, "Villa Shlomo"), "Atmosa")

    def test_match_ignores_case_and_surrounding_space(self):
        self.assertEqual(kiros.project_company(self.board, "  VILLA shlomo "), "Atmosa")

    def test_task_without_category_takes_its_projects_company(self):
        self.assertEqual(self.company("Call the architect"), "Atmosa")

    def test_category_wins_over_project(self):
        self.assertEqual(self.company("Sauna cert"), "Atmosa")
        self.assertEqual(self.company("Build v1"), "Studio Solay")

    def test_project_spanning_companies_gives_no_company(self):
        # Kiros is filed under Atmosa AND Studio Solay: better none than a wrong one.
        self.assertEqual(kiros.project_company(self.board, "Kiros"), "")
        self.assertEqual(self.company("Kiros onboarding copy"), "")

    def test_unknown_or_blank_project_gives_no_company(self):
        self.assertEqual(self.company("Loose end"), "")
        self.assertEqual(self.company("Plain task"), "")
        self.assertEqual(kiros.project_company(self.board, ""), "")

    def test_done_tasks_keep_their_project_linked(self):
        self.assertEqual(self.company("Ghost retro"), "Studio Solay")

    def test_task_without_category_never_links_a_project(self):
        # "Someday" lives only on a category-less task — nothing vouches for a company.
        self.assertEqual(kiros.project_company(self.board, "Someday"), "")
        self.assertNotIn("someday", self.board.project_links)

    def test_link_holds_whatever_the_section_order(self):
        board = kiros.parse_board(
            "## 🔥 Active set\n- [ ] Call · group:Villa\n- [ ] (AT-CON) Plan · group:Villa\n\n"
            "## 🎯 Fronts\n- [AT-CON] Consulting · surface:Atmosa\n")
        self.assertEqual(kiros.task_company(board, find(board, "Call")), "Atmosa")

    def test_deleted_category_falls_back_to_the_project(self):
        board = kiros.parse_board(BOARD + "\n## 📥 Inbox\n- [ ] (AT-GONE) Orphan · group:Villa Shlomo\n")
        self.assertEqual(kiros.task_company(board, find(board, "Orphan")), "Atmosa")


class _Handler(web.Handler):
    """Handler with the HTTP plumbing stubbed (see test_conflict)."""
    def __init__(self):
        self.captured = None

    def _json(self, payload, status=200, cookies=None):
        self.captured = (status, payload)


class WebUsesTheLink(unittest.TestCase):
    def setUp(self):
        self.board = kiros.parse_board(BOARD)

    def test_task_payload_carries_the_projects_company(self):
        rows = {r["title"]: r for r in web.tasks_payload(self.board, TODAY, {})["tasks"]}
        self.assertEqual(rows["Call the architect"]["company"], "Atmosa")
        self.assertEqual(rows["Layout"]["company"], "Atmosa")
        self.assertEqual(rows["Loose end"]["company"], "")

    def test_open_by_company_counts_project_only_tasks(self):
        stats = web.stats_payload([], self.board, TODAY, "week")
        by = {r["company"]: r["count"] for r in stats["open"]["byCompany"]}
        # Layout, Order tiles, Sauna cert + Call the architect (via its project)
        self.assertEqual(by["Atmosa"], 4)

    def test_calendar_event_names_the_projects_company(self):
        ics = web.ics_for(self.board, TODAY, {}, [])
        self.assertIn("SUMMARY:Atmosa: Call the architect", ics)

    def test_completion_logs_the_projects_company(self):
        uid = "u-projects-test"
        udir = web.user_dir(uid)
        if udir.exists():
            shutil.rmtree(udir)
        bp = web.ensure_user_data(uid)
        bp.write_text(BOARD, encoding="utf-8")
        raw = find(self.board, "Call the architect").raw
        h = _Handler()
        h._complete(uid, str(bp), {"raw": raw, "done": True})
        self.assertTrue(h.captured[1].get("ok"), h.captured)
        last = web.done_file(uid).read_text(encoding="utf-8").strip().splitlines()[-1]
        self.assertEqual(json.loads(last)["company"], "Atmosa")


if __name__ == "__main__":
    unittest.main()
