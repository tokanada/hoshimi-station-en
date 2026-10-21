# Release as akasha

Copy the prompt below into a new session running as the `akasha` user.

```text
Work in /mnt/irminsul/AkashaNetwork/websrv/hoshimi-station-en as user akasha.

Goal: publish a new data release from the current SQLite DB using the repo's existing release script. This should commit and push the release data repo, not commit unrelated changes in the source repo.

Before running anything:
1. Read docs/automation.md section 3 and docs/session-handoff.md "Publishing".
2. Verify the DB:
   sqlite3 -readonly data/hoshimi.sqlite3 "PRAGMA integrity_check; SELECT COUNT(*) FROM translation_units; SELECT COUNT(*), MAX(id) FROM translation_changes;"
   Expected: integrity ok, 436208 translation units, translation_changes count/max 131597.
3. Inspect the release mirror at /home/akasha/ipr-translation-data-en-public:
   git -C /home/akasha/ipr-translation-data-en-public status --short
   git -C /home/akasha/ipr-translation-data-en-public branch --show-current
   cat /home/akasha/ipr-translation-data-en-public/version.txt
   git -C /home/akasha/ipr-translation-data-en-public log -1 --oneline
   The mirror must be clean. If it has modified or untracked files, STOP and report them. Do not run git clean, git reset, or delete anything.
4. Make a safety backup of the mirror history:
   mkdir -p backups
   git -C /home/akasha/ipr-translation-data-en-public bundle create \
     "/mnt/irminsul/AkashaNetwork/websrv/hoshimi-station-en/backups/ipr-translation-data-en-before-release-$(date +%Y%m%d_%H%M%S).bundle" --all

Publish:
   cd /mnt/irminsul/AkashaNetwork/websrv/hoshimi-station-en
   python3 scripts/publish_release.py \
     --db data/hoshimi.sqlite3 \
     --mirror /home/akasha/ipr-translation-data-en-public \
     --include-new \
     --push

This may take around 9 minutes. Let it finish; do not interrupt it.

After it finishes:
- Confirm exit code 0 and that it printed "published <VER>".
- Verify the mirror is clean:
  git -C /home/akasha/ipr-translation-data-en-public status --short
- Verify version.txt matches the printed version.
- Verify the latest commit is "Release <VER>":
  git -C /home/akasha/ipr-translation-data-en-public log -1 --oneline
- Verify local HEAD matches origin/main:
  git -C /home/akasha/ipr-translation-data-en-public rev-parse HEAD
  git -C /home/akasha/ipr-translation-data-en-public rev-parse origin/main
- Report the release version, commit hash, and changed-file summary.

Safety rules:
- Do not commit unrelated changes in /mnt/irminsul/AkashaNetwork/websrv/hoshimi-station-en.
- Do not delete backups or any source files.
- Do not use git clean/reset in the source repo.
- If the release script fails, stop and report the exact error. Do not guess or manually repair the mirror unless explicitly asked.
```
