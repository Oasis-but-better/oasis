#!/usr/bin/env bash
# skills installer: every folder of the repo is a skill. This sets up every agent CLI on the machine from them.
#
# Skills: ~/.agents/skills is the shared home. Each skill of the repo is linked into it,
# then everything in the home is linked into each agent's own skills folder:
#   Claude Code   ~/.claude/skills/<name>
#   Antigravity   ~/.gemini/config/skills/<name>
#   Codex         ~/.codex/skills/<name>
# Always-on rules (skill `brain`: brain/AGENTS.md head + one overlay per harness):
#   ~/.claude/CLAUDE.md   @-imports of brain/AGENTS.md and brain/claude.md
#   ~/.gemini/GEMINI.md   generated: head + brain/gemini.md (rewritten on each run)
#   ~/.codex/AGENTS.md    generated: head + brain/codex.md (rewritten on each run)
# Harness parts, found by convention inside any skill:
#   <skill>/claude/agents/*.md        linked into ~/.claude/agents
#   <skill>/claude/workflows/*.js     linked into ~/.claude/workflows
#   <skill>/claude/settings.json      jq-merged into ~/.claude/settings.json (merged, never overwritten)
#   <skill>/antigravity/hooks.json    jq-merged into ~/.gemini/config/hooks.json by hook name
# Hook scripts (skill `hooks`): hooks/*.py linked into ~/.claude/hooks, hooks/loop_summary.py into
#   ~/.gemini/config/hooks. Settings point at those links, so the scripts must never move in the repo:
#   a pull without a rerun must not break a hook.
# Only links and the generated files are created or removed. A real folder that is in the way of a repo skill
# (an old copy) is moved to ~/.agents/skills-backup/<timestamp>/<dir>/<name>, outside every skills folder (a
# harness would load it as a skill), and linked over. Another real skill folder is left alone. A real file in the
# way of rules, agents, workflows or hooks is moved to <name>.pre-oasis. --uninstall restores both (and the old
# <name>.pre-agent-kit backups). Nothing is deleted.
# Safe to run again after a pull, or after adding or removing a skill.
#
# Usage: oasis skills [install]    install or refresh
#        oasis skills --check      report missing or drifted links and dead ~ paths; change nothing;
#                                  exit 1 on drift
#        oasis skills --uninstall  remove every link and generated file this repo made, restore backups
# Moved from the skills repo's scripts/install.sh. `oasis skills` runs this file (daemon/scripts/skills-link.sh).

set -euo pipefail
shopt -s nullglob
# The skills repo: OASIS_SKILLS_REPO (set by `oasis skills --repo`), default ~/skills.
KIT="$(cd "${OASIS_SKILLS_REPO:-$HOME/skills}" 2>/dev/null && pwd -P)" || { echo "skills repo not found: ${OASIS_SKILLS_REPO:-$HOME/skills}" >&2; exit 1; }
HOME_SKILLS="$HOME/.agents/skills"
AGENT_DIRS=("$HOME/.claude/skills" "$HOME/.gemini/config/skills" "$HOME/.codex/skills")
CLAUDE_DIR="$HOME/.claude"
MARK="oasis skills: generated"
OLD_MARK="agent-kit: generated"
BAK=".pre-oasis"
OLD_BAK=".pre-agent-kit"
SKILL_BAK="$HOME/.agents/skills-backup"
STAMP="$(date +%Y%m%d-%H%M%S)"
# The repo path as it is written into generated files: ~/... when the clone is under $HOME.
if [[ "$KIT" == "$HOME"/* ]]; then KIT_T="~${KIT#"$HOME"}"; else KIT_T="$KIT"; fi
# (dir|pattern) pairs for file links: each file matching "$KIT"/<pattern> is linked into <dir>.
FILE_LINKS=("$CLAUDE_DIR/agents|*/claude/agents/*.md" "$CLAUDE_DIR/workflows|*/claude/workflows/*.js"
            "$CLAUDE_DIR/hooks|hooks/*.py" "$HOME/.gemini/config/hooks|hooks/loop_summary.py")
SETTINGS="$CLAUDE_DIR/settings.json"
AG_HOOKS="$HOME/.gemini/config/hooks.json"
CLAUDE_PARTS=("$KIT"/*/claude/settings.json)
AG_PARTS=("$KIT"/*/antigravity/hooks.json)

in_kit() { # in_kit <path>: its folder resolves into the repo (a skills dir that is a symlink to the repo). Never touch these.
  local d; d="$(cd "$(dirname "$1")" 2>/dev/null && pwd -P)" || return 1
  [[ "$d" == "$KIT" || "$d" == "$KIT"/* ]]
}

is_repo_skill() { [[ -f "$KIT/$(basename "$1")/SKILL.md" ]]; }

stash_skill() { # stash_skill <real folder>: move it out of the skills folders, record where it came from
  local dir; dir="$(dirname "$1")"
  local tag="${dir#"$HOME"/}"; tag="${tag//\//_}"
  local b="$SKILL_BAK/$STAMP/$tag/$(basename "$1")" n=1
  while [[ -e "$b" ]]; do b="$SKILL_BAK/$STAMP/$tag/$(basename "$1").$n"; n=$((n + 1)); done
  mkdir -p "$(dirname "$b")"
  mv "$1" "$b"; echo "$1|$b" >> "$SKILL_BAK/$STAMP/MANIFEST"
  echo "backed up $1 -> $b"
}

link() { # link <source> <target>: skills; a real folder that shadows a repo skill is backed up, any other is left alone
  if in_kit "$2"; then return 0; fi
  if [[ -d "$2" && ! -L "$2" ]] && is_repo_skill "$2"; then stash_skill "$2"; fi
  if [[ -L "$2" || ! -e "$2" ]]; then ln -sfn "$1" "$2"; else echo "skip $2: a real folder is there"; fi
}

backup() { # backup <path>: move a real file aside, never delete
  local b="$1$BAK" n=1
  while [[ -e "$b" || -L "$b" ]]; do b="$1$BAK.$n"; n=$((n + 1)); done
  mv "$1" "$b"; echo "backed up $1 -> $b"
}

link_file() { # link_file <source> <target>: back up a real file first
  if in_kit "$2"; then return 0; fi
  if [[ -e "$2" && ! -L "$2" ]]; then backup "$2"; fi
  ln -sfn "$1" "$2"
}

drop_dangling() { # drop_dangling <dir> <prefix>...: remove broken links in <dir> that point under a prefix
  local dir="$1"; shift
  [[ -d "$dir" ]] || return 0
  for l in "$dir"/*; do
    [[ -L "$l" && ! -e "$l" ]] || continue
    local t; t="$(readlink "$l")"
    for p in "$@"; do [[ "$t" == "$p"/* ]] && { rm "$l"; break; }; done
  done
}

gen_body() { # gen_body <overlay>: generated text for harnesses without @imports
  echo "<!-- $MARK, edit $KIT_T/brain and rerun install.sh -->"
  cat "$KIT/brain/AGENTS.md"
  echo
  cat "$KIT/brain/$1"
}

claude_body() { # Claude imports by path, so a pull is live without a rerun
  echo "<!-- $MARK, edit $KIT_T/brain and rerun install.sh -->"
  echo "@$KIT_T/brain/AGENTS.md"
  echo "@$KIT_T/brain/claude.md"
}

is_ours() { [[ -f "$1" && ! -L "$1" ]] && grep -q -e "$MARK" -e "$OLD_MARK" "$1"; }

write_generated() { # write_generated <dest> <body-function> [arg]
  local dest="$1"; shift
  if [[ -e "$dest" || -L "$dest" ]] && ! is_ours "$dest"; then backup "$dest"; fi
  mkdir -p "$(dirname "$dest")"
  "$@" > "$dest"
}

generated_targets() { # prints "dest|function|arg" lines
  echo "$CLAUDE_DIR/CLAUDE.md|claude_body|"
  echo "$HOME/.gemini/GEMINI.md|gen_body|gemini.md"
  echo "$HOME/.codex/AGENTS.md|gen_body|codex.md"
}

restore_backup() { # a .pre-oasis backup, else an old .pre-agent-kit one
  [[ -e "$1" ]] && return 0
  local b
  for b in "$1$BAK" "$1$OLD_BAK"; do
    if [[ -e "$b" ]]; then mv "$b" "$1" && echo "restored $1"; return 0; fi
  done
  return 0
}

restore_skill_folders() { # put back every folder stash_skill moved, unless something is there now
  # Newest first: when a path was backed up twice, the newest copy is restored and the older one stays in the backup.
  local ms=("$SKILL_BAK"/*/MANIFEST) lines=() i j orig bak
  for ((i = ${#ms[@]} - 1; i >= 0; i--)); do
    lines=()
    while IFS= read -r l; do lines+=("$l"); done < "${ms[i]}"
    for ((j = ${#lines[@]} - 1; j >= 0; j--)); do
      IFS='|' read -r orig bak <<< "${lines[j]}"
      [[ -n "$orig" && -e "$bak" && ! -e "$orig" && ! -L "$orig" ]] && mv "$bak" "$orig" && echo "restored $orig"
    done
  done
  return 0
}

partial() { # partial: every <skill>/claude/settings.json as one object; hook lists are concatenated per event
  jq -s 'reduce .[] as $f ({}; (. * ($f | del(.hooks)))
           | .hooks = reduce (($f.hooks // {}) | to_entries[]) as $e (.hooks // {}; .[$e.key] += $e.value))' \
     "${CLAUDE_PARTS[@]}"
}

jq_merge() { # jq_merge: prints merged settings JSON on stdout
  jq --argjson p "$(partial)" '
    .hooks = (reduce ($p.hooks | keys[]) as $ev (.hooks // {};
        .[$ev] = ((.[$ev] // [])
          # An entry with the commands of a kit entry belongs to the kit: keep its place, refresh its matcher.
          | map([.hooks[]?.command] as $c | ([$p.hooks[$ev][] | select([.hooks[].command] == $c)][0]) // .)
          | . as $cur
          | ($cur | [.[].hooks[]?.command] | join("\n")) as $cmds
          # An owner entry that already runs the same script (own path) is left as is; no kit entry is added.
          | $cur + [ $p.hooks[$ev][]
              | select(([.hooks[].command | capture("(?<b>[^/\" ]+\\.py)").b]
                        | all(. as $b | $cmds | contains($b))) | not) ])))
    | .env = (($p.env // {}) + (.env // {}))
    | .permissions.defaultMode //= $p.permissions.defaultMode
    | .attribution //= $p.attribution' "$SETTINGS"
}

jq_unmerge() { # jq_unmerge: settings JSON without the hook entries this repo added
  jq --argjson p "$(partial)" '
    ([$p.hooks[]?[].hooks[].command]) as $ours
    | if .hooks then .hooks |= (with_entries(.value |= map(if .hooks then .hooks |= map(select(.command as $c | $ours | index($c) | not)) else . end
            | select((.hooks // [1]) | length > 0)))
        | with_entries(select(.value | length > 0))) else . end
    | if .hooks == {} then del(.hooks) else . end' "$SETTINGS"
}

ag_partial() { jq -s 'add // {}' "${AG_PARTS[@]}"; }

ag_merge() { # ag_merge: Antigravity hooks.json with this repo's named hooks on top
  if [[ -f "$AG_HOOKS" ]]; then jq --argjson p "$(ag_partial)" '. + $p' "$AG_HOOKS"; else ag_partial; fi
}

# ---------------------------------------------------------------- uninstall
if [[ "${1:-}" == "--uninstall" ]]; then
  dirs=("$HOME_SKILLS" "${AGENT_DIRS[@]}")
  for pair in "${FILE_LINKS[@]}"; do dirs+=("${pair%%|*}"); done
  for dir in "${dirs[@]}"; do
    [[ -d "$dir" ]] || continue
    for l in "$dir"/*; do
      [[ -L "$l" ]] || continue
      t="$(readlink "$l")"
      if [[ "$t" == "$KIT"/* ]]; then rm "$l"; restore_backup "$l"; fi
    done
  done
  for dir in "${AGENT_DIRS[@]}"; do drop_dangling "$dir" "$HOME_SKILLS"; done
  restore_skill_folders
  while IFS='|' read -r dest _ _; do
    if is_ours "$dest"; then rm "$dest"; restore_backup "$dest"; fi
  done < <(generated_targets)
  if [[ -f "$SETTINGS" ]] && (( ${#CLAUDE_PARTS[@]} )) && command -v jq >/dev/null; then
    out="$(jq_unmerge)" && printf '%s\n' "$out" > "$SETTINGS.tmp.$$" && mv "$SETTINGS.tmp.$$" "$SETTINGS" \
      && echo "removed repo hook entries from $SETTINGS (permissions and env left as is)"
  fi
  if [[ -f "$AG_HOOKS" ]] && (( ${#AG_PARTS[@]} )) && command -v jq >/dev/null; then
    out="$(jq --argjson p "$(ag_partial)" 'with_entries(select(.key as $k | $p | has($k) | not))' "$AG_HOOKS")" \
      && printf '%s\n' "$out" > "$AG_HOOKS.tmp.$$" && mv "$AG_HOOKS.tmp.$$" "$AG_HOOKS" \
      && echo "removed repo hook entries from $AG_HOOKS"
  fi
  echo "skills links removed"
  exit 0
fi

# -------------------------------------------------------------------- check
if [[ "${1:-}" == "--check" ]]; then
  drift=0
  bad() { echo "DRIFT $*"; drift=$((drift + 1)); }
  chk_link() { # chk_link <expected-target> <link>
    if in_kit "$2"; then return 0; fi
    if [[ ! -L "$2" ]]; then
      if [[ -d "$2" ]] && is_repo_skill "$2"; then bad "$2: old real folder shadows the repo skill. Fix: oasis skills (backs it up, then links)"
      elif [[ -e "$2" ]]; then bad "$2: real file, not a link"; else bad "$2: missing"; fi
    elif [[ "$(readlink "$2")" != "$1" ]]; then bad "$2: points to $(readlink "$2")"
    fi
  }
  for d in "$KIT"/*/; do
    d="${d%/}"
    [[ -f "$d/SKILL.md" ]] || continue
    chk_link "$d" "$HOME_SKILLS/$(basename "$d")"
  done
  for dest in "${AGENT_DIRS[@]}"; do
    for d in "$HOME_SKILLS"/*; do
      [[ -f "$d/SKILL.md" ]] || continue
      chk_link "$HOME_SKILLS/$(basename "$d")" "$dest/$(basename "$d")"
    done
  done
  for pair in "${FILE_LINKS[@]}"; do
    dir="${pair%%|*}"
    for f in "$KIT"/${pair#*|}; do
      [[ -f "$f" ]] || continue
      chk_link "$f" "$dir/$(basename "$f")"
    done
  done
  while IFS='|' read -r dest fn arg; do
    if [[ ! -f "$dest" ]]; then bad "$dest: missing"
    elif ! is_ours "$dest"; then bad "$dest: not generated by the repo"
    # shellcheck disable=SC2086
    elif [[ "$("$fn" $arg)" != "$(cat "$dest")" ]]; then bad "$dest: out of date"
    fi
  done < <(generated_targets)
  if ! command -v jq >/dev/null; then echo "note: jq missing, settings and hooks merge not checked"
  else
    if (( ${#CLAUDE_PARTS[@]} )); then
      if [[ ! -f "$SETTINGS" ]]; then bad "$SETTINGS: missing"
      elif [[ "$(jq_merge)" != "$(jq . "$SETTINGS")" ]]; then bad "$SETTINGS: repo hooks, env, defaultMode or attribution not merged"
      fi
    fi
    if (( ${#AG_PARTS[@]} )); then
      if [[ ! -f "$AG_HOOKS" ]]; then bad "$AG_HOOKS: missing"
      elif [[ "$(ag_merge)" != "$(jq . "$AG_HOOKS")" ]]; then bad "$AG_HOOKS: repo hooks not merged"
      fi
    fi
  fi
  # Dead ~ paths in the skills. Placeholders, per-machine folders and the old spec are skipped.
  while IFS= read -r p; do
    [[ -n "$p" ]] || continue
    case "$p" in "~/Scratch"*|"~/.claude/projects"*|"~/.agents/loops"*|"~/.local/bin"*|"~/.oasis"*) continue ;; esac
    full="$HOME${p#\~}"
    [[ "$p" == "~/skills"* && ! -e "$HOME/skills" ]] && full="$KIT${p#\~/skills}"
    [[ -e "$full" ]] || bad "dead path $p"
  done < <(grep -rhoE --exclude-dir=.git --exclude-dir=.archive --exclude-dir=node_modules --exclude='spec-*.md' \
             '~/[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)*' "$KIT"/*/ 2>/dev/null | sed -E 's/[.,]+$//' | sort -u)
  if (( drift )); then echo "CHECK FAIL: $drift drift item(s)"; exit 1; fi
  echo "CHECK PASS: no drift"
  exit 0
fi

# ------------------------------------------------------------------ install
mkdir -p "$HOME_SKILLS"

# 1. Repo skills into the home.
n=0
for d in "$KIT"/*/; do
  d="${d%/}"
  [[ -f "$d/SKILL.md" ]] || continue
  link "$d" "$HOME_SKILLS/$(basename "$d")"
  n=$((n + 1))
done
# Drop links to skills the repo no longer has (and to the old ~/.oasis/skills copy).
drop_dangling "$HOME_SKILLS" "$KIT" "$HOME/.oasis/skills"

# 2. Everything in the home into each agent's folder.
for dest in "${AGENT_DIRS[@]}"; do
  mkdir -p "$dest"
  for d in "$HOME_SKILLS"/*; do
    [[ -f "$d/SKILL.md" ]] || continue
    link "$HOME_SKILLS/$(basename "$d")" "$dest/$(basename "$d")"
  done
  drop_dangling "$dest" "$HOME_SKILLS"
done

# 3. Always-on rules: skill `brain`, head plus one overlay per harness.
while IFS='|' read -r dest fn arg; do
  # shellcheck disable=SC2086
  write_generated "$dest" "$fn" $arg
done < <(generated_targets)

# 4. Claude agents and workflows, and the hook scripts of each harness. A real file is backed up first.
for pair in "${FILE_LINKS[@]}"; do
  dir="${pair%%|*}"
  mkdir -p "$dir"
  for f in "$KIT"/${pair#*|}; do
    [[ -f "$f" ]] || continue
    link_file "$f" "$dir/$(basename "$f")"
  done
  drop_dangling "$dir" "$KIT"
done

# 5. Merge every <skill>/claude/settings.json into ~/.claude/settings.json.
if (( ${#CLAUDE_PARTS[@]} )); then
  if ! command -v jq >/dev/null; then
    echo "skip settings merge: jq not found (install jq and rerun)"
  else
    mkdir -p "$CLAUDE_DIR"
    had_settings=0
    if [[ -f "$SETTINGS" ]]; then had_settings=1; else echo '{}' > "$SETTINGS"; fi
    if out="$(jq_merge)"; then
      if [[ "$out" != "$(jq . "$SETTINGS")" ]]; then
        # Back up only a file the owner had; a new one has nothing to save.
        (( had_settings )) && [[ ! -e "$SETTINGS$BAK" ]] && cp "$SETTINGS" "$SETTINGS$BAK"
        printf '%s\n' "$out" > "$SETTINGS.tmp.$$" && mv "$SETTINGS.tmp.$$" "$SETTINGS"
        echo "merged repo settings into $SETTINGS"
      fi
    else
      echo "skip settings merge: could not parse $SETTINGS"
    fi
  fi
fi

# 6. Merge every <skill>/antigravity/hooks.json into the Antigravity hooks.
if (( ${#AG_PARTS[@]} )); then
  if ! command -v jq >/dev/null; then
    echo "skip Antigravity hooks: jq not found (install jq and rerun)"
  elif out="$(ag_merge)"; then
    if [[ ! -f "$AG_HOOKS" || "$out" != "$(jq . "$AG_HOOKS")" ]]; then
      mkdir -p "$(dirname "$AG_HOOKS")"
      [[ ! -f "$AG_HOOKS" || -e "$AG_HOOKS$BAK" ]] || cp "$AG_HOOKS" "$AG_HOOKS$BAK"
      printf '%s\n' "$out" > "$AG_HOOKS.tmp.$$" && mv "$AG_HOOKS.tmp.$$" "$AG_HOOKS"
      echo "merged repo hooks into $AG_HOOKS"
    fi
  else
    echo "skip Antigravity hooks: could not parse $AG_HOOKS"
  fi
fi

echo "skills: $n repo skills; $(ls "$HOME_SKILLS" | wc -l | tr -d ' ') in $HOME_SKILLS; linked into ${#AGENT_DIRS[@]} agent folders"
