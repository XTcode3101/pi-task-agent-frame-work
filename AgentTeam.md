# Agent Team: pi-agent-framework-team

Goal: Thực hiện plan `docs/superpowers/plans/2026-11-27-pi-tool-agent.md` (spec: `docs/superpowers/specs/2026-11-27-pi-tool-agent-design.md`). Lead giao từng task, worker-1 cài đặt, reviewer-1 kiểm tra trước khi sang task kế.

## Members

| Name | Role | Agent ID | Provider/Model | Status |
|------|------|----------|----------------|--------|
| lead | Coordinates, assigns tasks, merges results | fd1cfbd8-ec55-4226-ba3a-44960147aa73 | claude/claude-sonnet-5-5 | running |
| worker-1 | Implements one plan task at a time (TDD, commit) | 2827ebce-912b-48c4-95c9-fdb676ad1c37 | codex/gpt-6.2-sol | awaiting review |
| reviewer-1 | Reviews worker-1's work per task (read-only, no code edits) | 07a93c0e-e816-4c13-bbf7-478b2789764f | codex/gpt-6.2-sol | running |
| reviewer-2 | Second reviewer (parallel reviews, read-only) | f445a060-f1ca-4ce7-97a1-a66df72e63f7 | codex/gpt-6.2-sol | running |
| worker-2 | Plan Task 4 (outputSchema + submit_result) | 9ed59e1b-c8ce-43f8-b018-b175a004ad07 | codex/gpt-6.2-sol | running |
| worker-3 | Plan Task 6 (jobQueue) | ac82efaa-2e90-4fc7-9fee-f86cb9c7f889 | codex/gpt-6.2-sol | running |
| worker-4 | Plan Task 7 (runLogger) | 09c76e08-e8d9-45a5-9024-695f699488b3 | codex/gpt-6.2-sol | running |

## Talking to a teammate

    paseo send <agent-id> "<message>"

Always include who you are and what you need. Report to the lead with:

    paseo send fd1cfbd8-ec55-4226-ba3a-44960147aa73 "<name>: <result or blocker>"

## Creating a new teammate

    paseo run --no-wait --json --title "<name>" --provider <provider>/<model> --mode full-access \
      --label team=pi-agent-framework-team --label role=<role> "<prompt>"

Default for new members: codex/gpt-6.2-sol, mode `full-access`.
Add the new member to the table above.

## Rules

- Lead assigns work; workers do not reassign each other.
- Reviewer reads the worker's changes and replies to the worker and lead; reviewer does not edit code.
- Update your own row's Status when it changes.

## Parallel work rules (shared workspace)

- Task 3 (worker-1), 4 (worker-2), 6 (worker-3), 7 (worker-4) chạy song song; chỉ sửa file thuộc task của mình.
- Dùng kiểu chung ở `src/types.ts` (RunFile, RunInput, RunOutcome); không định nghĩa lại.
- Chỉ `git add <file của mình>` + `git commit -- <file của mình>` (không `git add -A`); gặp `index.lock` thì chờ vài giây rồi thử lại.
- Chạy test riêng: `node --import tsx --test test/<file>.test.ts`; `npm run check` có thể báo lỗi ở file của task khác đang làm dở, chỉ cần file của mình sạch.
