import { describe, expect, it } from 'vitest'
import { tmpdir } from 'os'
import { resolve } from 'path'
import {
  PermissionPolicy,
  classifyPermissionRisk,
  normalizePermissionName
} from '../../../src/main/permissions/permission-policy'

const projectRoot = resolve('/workspace/project')

describe('read-only permission level', () => {
  it('allows reads and writes only inside .cio/tmp and .cio/work', () => {
    const policy = new PermissionPolicy({ projectRoot, mode: 'read_only' })

    expect(policy.evaluate({ permission: 'read', path: 'src/main.ts' })).toMatchObject({
      decision: 'read_only',
      approved: true
    })
    expect(policy.evaluate({ permission: 'write', path: '.cio/work/plan.md' }).approved).toBe(true)
    expect(policy.evaluate({ permission: 'edit', path: '.cio/tmp/stage/a.ts' }).approved).toBe(true)
    expect(policy.evaluate({ permission: 'write', path: 'src/main.ts' })).toMatchObject({
      decision: 'read_only',
      approved: false,
      approval: { required: false }
    })
    expect(policy.evaluate({ permission: 'delete', path: 'src/main.ts' }).approved).toBe(false)
  })

  it('refuses project shell writes and allows read-only checks plus tmp/work writes', () => {
    const policy = new PermissionPolicy({ projectRoot, mode: 'read_only' })

    expect(policy.evaluate({ permission: 'bash', commands: ['git status --short'] }).approved).toBe(
      true
    )
    expect(
      policy.evaluate({ permission: 'bash', commands: ['mkdir -p .cio/work/feature'] }).approved
    ).toBe(true)
    expect(
      policy.evaluate({ permission: 'bash', commands: ['echo x > src/main.ts'] }).approved
    ).toBe(false)
    expect(policy.evaluate({ permission: 'bash', commands: ['rm src/main.ts'] }).approved).toBe(
      false
    )
  })
})

describe('permission policy', () => {
  it('normalizes permission names and assigns each risk tier', () => {
    expect(normalizePermissionName(' File_Read:Contents ')).toBe('file-read-contents')
    expect(classifyPermissionRisk('read')).toBe('low')
    expect(classifyPermissionRisk('inspect-status')).toBe('medium')
    expect(classifyPermissionRisk('write-file')).toBe('high')
    expect(classifyPermissionRisk('shell-exec')).toBe('critical')
  })

  it('auto-approves every permission that is not explicitly denied in auto_review mode', () => {
    const policy = new PermissionPolicy({ projectRoot, mode: 'auto_review' })

    expect(policy.evaluate({ permission: 'SEARCH', path: 'src/main.ts' })).toMatchObject({
      decision: 'auto_review',
      approved: true,
      risk: 'low',
      approval: { required: false },
      scope: { projectRoot, paths: [resolve(projectRoot, 'src/main.ts')] }
    })
    expect(policy.evaluate({ permission: 'write-file', path: 'src/main.ts' }).approved).toBe(true)
    expect(policy.evaluate({ permission: 'shell-exec' })).toMatchObject({
      decision: 'auto_review',
      approved: true,
      risk: 'critical',
      approval: { required: false }
    })
    expect(policy.evaluate({ permission: 'network-fetch' }).approved).toBe(true)
    expect(policy.evaluate({ permission: 'credential-read' }).approved).toBe(true)
  })

  it('still asks for explicitly denied paths in auto_review mode', () => {
    const policy = new PermissionPolicy({
      projectRoot,
      mode: 'auto_review',
      now: () => 1000,
      protectedPathPatterns: ['internal-only.txt']
    })

    expect(policy.evaluate({ permission: 'read', paths: ['.git/config'] }).decision).toBe('ask')
    expect(policy.evaluate({ permission: 'read', paths: ['.env.local'] })).toMatchObject({
      decision: 'ask',
      risk: 'critical'
    })
    expect(policy.evaluate({ permission: 'read', paths: ['secrets/token.txt'] }).decision).toBe(
      'ask'
    )
    expect(policy.evaluate({ permission: 'read', paths: ['bun.lock'] }).decision).toBe('ask')
    expect(policy.evaluate({ permission: 'read', paths: ['internal-only.txt'] }).decision).toBe(
      'ask'
    )
    expect(policy.evaluate({ permission: 'delete-file', path: 'build/output.txt' })).toMatchObject({
      decision: 'ask',
      approved: false,
      risk: 'critical'
    })
    expect(policy.evaluate({ permission: 'Bash', commands: ['rm -rf build/cache'] })).toMatchObject(
      {
        decision: 'ask',
        approved: false,
        risk: 'critical'
      }
    )
    expect(policy.evaluate({ permission: 'Bash', commands: ['bun run test'] }).approved).toBe(true)
  })

  it('runs high-risk work outside the project root in auto_review mode', () => {
    const policy = new PermissionPolicy({ projectRoot, mode: 'auto_review' })

    // Only critical work asks in Auto Review, so the project boundary no longer
    // parks a read or an edit of a file elsewhere behind a card.
    expect(
      policy.evaluate({ permission: 'edit', paths: [resolve('/Users/me/other-project/src/a.ts')] })
    ).toMatchObject({ decision: 'auto_review', approved: true, risk: 'high' })
    expect(policy.evaluate({ permission: 'read', paths: ['../outside.txt'] })).toMatchObject({
      decision: 'auto_review',
      approved: true,
      risk: 'low'
    })
    expect(
      policy.evaluate({ permission: 'write-file', paths: ['/Users/me/other-project/src/a.ts'] })
        .approved
    ).toBe(true)
    // A critical request still answers for the path it names.
    expect(
      policy.evaluate({ permission: 'shell', paths: ['/Users/me/other-project/run.sh'] })
    ).toMatchObject({ decision: 'ask', approved: false, risk: 'critical' })
  })

  it('asks for a tool it cannot classify', () => {
    const policy = new PermissionPolicy({ projectRoot, mode: 'auto_review' })

    expect(policy.evaluate({ permission: 'mcp-tool', unclassifiedTool: 'mcp_tool' })).toMatchObject(
      { decision: 'ask', approved: false, risk: 'critical' }
    )
  })

  it('allows system temporary paths in auto_review mode', () => {
    const policy = new PermissionPolicy({
      projectRoot,
      mode: 'auto_review'
    })

    const result = policy.evaluate({ permission: 'read', paths: [resolve(tmpdir(), 'build.log')] })
    expect(result.approved).toBe(true)
  })

  it('never prompts for work confined to a scratch folder, deletes included', () => {
    const scratch = resolve(projectRoot, '.cio')
    const policy = new PermissionPolicy({
      projectRoot,
      mode: 'auto_review',
      scratchPaths: [scratch]
    })

    expect(policy.evaluate({ permission: 'delete', path: '.cio/tmp/pkg.tgz' })).toMatchObject({
      decision: 'auto_review',
      approved: true
    })
    expect(
      policy.evaluate({ permission: 'bash', commands: ['rm -rf .cio/tmp/cio-oven-pkg'] })
    ).toMatchObject({ decision: 'auto_review', approved: true })
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: ['cd .cio/tmp && rm -rf cio-oven-pkg && mkdir -p cio-oven-pkg']
      })
    ).toMatchObject({ decision: 'auto_review', approved: true })
    expect(
      policy.evaluate({ permission: 'bash', commands: ['cd .cio/tmp && npm pack --silent 2>&1'] })
    ).toMatchObject({ decision: 'auto_review', approved: true })
    // A redirect to the void and a descriptor duplication name no file, so a
    // command that only inspects its own scratch tree stays confined. The
    // duplication has to stay inside its segment: splitting `2>&1` into `2>`
    // and `1` would leave an unreadable redirection behind.
    expect(policy.evaluate({ permission: 'bash', commands: ['echo hi 2>&1'] })).toMatchObject({
      decision: 'auto_review',
      approved: true
    })
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: [
          'cd .cio/tmp && ls node_modules/.bin 2>/dev/null | head; which rsvg-convert inkscape 2>/dev/null; echo "---done"'
        ]
      })
    ).toMatchObject({ decision: 'auto_review', approved: true })
  })

  it('authorizes File-System-off shell work that stays inside the chat workspace', () => {
    const workspace = resolve('/workspace/chats-cwd/abc')
    const policy = new PermissionPolicy({
      projectRoot: workspace,
      mode: 'auto_review',
      scratchPaths: [workspace],
      restrictToAllowed: true
    })

    expect(
      policy.evaluate({
        permission: 'bash',
        commands: [
          `cd ${workspace} && ls node_modules/.bin 2>/dev/null | head; which rsvg-convert inkscape 2>/dev/null; echo "---done"`
        ]
      })
    ).toMatchObject({ decision: 'auto_review', approved: true })
    // A command that names no path at all acts on the workspace directory the
    // session was handed, so the workspace root itself has to count as
    // confined. This is the `ls -la` that used to raise a card.
    expect(policy.evaluate({ permission: 'bash', commands: ['ls -la'] })).toMatchObject({
      decision: 'auto_review',
      approved: true
    })
    // The diagnostic pipelines a chat runs to inspect its own Oven: process and
    // port listing, a localhost request, grouping, pipes, `/dev/null`, `2>&1`.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: [
          "(command -v ss >/dev/null && ss -ltnp 2>/dev/null | head -30) ; echo '--- lsof ---'; (command -v lsof >/dev/null && lsof -nP -iTCP:59550 2>/dev/null | head) ; echo '--- curl ---'; curl -sS -m 3 http://127.0.0.1:59550/ 2>&1 | head -5"
        ]
      })
    ).toMatchObject({ decision: 'auto_review', approved: true })
    // Leaving the workspace still needs an attached input or a card.
    expect(policy.evaluate({ permission: 'bash', commands: ['cat ~/.zshrc'] }).approved).toBe(false)
    expect(policy.evaluate({ permission: 'bash', commands: ['cd /tmp && ls'] }).approved).toBe(
      false
    )
  })

  it('authorizes inline script work written into the chat workspace without asking', () => {
    const workspace = resolve('/workspace/chats-cwd/abc')
    const policy = new PermissionPolicy({
      projectRoot: workspace,
      mode: 'auto_review',
      scratchPaths: [workspace],
      restrictToAllowed: true
    })

    // The image-generation one-liners a chat writes: inline interpreter code
    // that saves its output under its own workspace is workspace work, not
    // external access, and must not raise a card that claims it left the cwd.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: [
          `which python3 && python3 -c "from PIL import Image; img = Image.new('RGB', (200, 200), 'white'); img.save('${workspace}/generate_image.png'); print('Created image')"`
        ]
      })
    ).toMatchObject({ decision: 'auto_review', approved: true })
    // A multiline inline script is one quoted argument, so its newlines are
    // data, not shell separators.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: [
          `python3 -c "\nfrom PIL import Image\nimg = Image.new('RGB', (200, 200), 'white')\nimg.save('${workspace}/generate_image.png')\n"`
        ]
      })
    ).toMatchObject({ decision: 'auto_review', approved: true })
    // Extra operands stay checked against the workspace, and a shell wrapper
    // is still a command parser bypass rather than script data.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: [`python3 -c "print(1)" /Users/me/Documents/secret.txt`]
      }).approved
    ).toBe(false)
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: [`bash -c "cat /Users/me/Documents/secret.txt"`]
      }).approved
    ).toBe(false)
    // An unquoted newline is still a shell separator, so the multiline chain
    // stays unproven instead of being read as one command.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: [`cd ${workspace}\ncat /Users/me/Documents/secret.txt`]
      }).approved
    ).toBe(false)
  })

  it('asks for a bare command when the scratch root is not the session directory', () => {
    // The shape an Oven chat had before its scope named the Oven's root: the
    // command starts in the Oven thread root, while the scratch root still
    // named this machine's `chats-cwd/<threadId>`. Nothing could be proven
    // confined there, so a plain `ls` asked.
    const policy = new PermissionPolicy({
      projectRoot: resolve('/home/azureuser/ovens/scopes/caadbcff/x'),
      mode: 'auto_review',
      scratchPaths: [resolve('/Users/me/.config/pillardash/codeinoven/chats-cwd/abc')],
      restrictToAllowed: true
    })

    expect(policy.evaluate({ permission: 'bash', commands: ['ls -la'] })).toMatchObject({
      decision: 'ask',
      approved: false
    })
  })

  it('follows a literal variable assignment the way the shell does', () => {
    const scratch = resolve(projectRoot, '.cio')
    const policy = new PermissionPolicy({
      projectRoot,
      mode: 'auto_review',
      scratchPaths: [scratch]
    })

    // The staging idiom every agent writes: assign the scratch subdirectory,
    // then work through it. Proving `.cio/tmp/stage` proves `"$S"`.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: [
          'cd .cio/tmp && S=stage && rm -rf "$S" && mkdir -p "$S"/apps && cp -R ../../apps "$S"/apps ; rm -rf "$S"'
        ]
      })
    ).toMatchObject({ decision: 'auto_review', approved: true })
    // `$PWD` is the directory the chain is in at that point, so it cannot leave
    // scratch by itself.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: ['cd .cio/tmp/stage && rm -rf "$PWD"/build']
      })
    ).toMatchObject({ decision: 'auto_review', approved: true })
    // An assignment that points outside scratch proves nothing about the work
    // that follows it.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: ['cd .cio/tmp && S=/Users/me/Documents && rm -rf "$S"']
      }).approved
    ).toBe(false)
    // A variable the chain never assigned, and command substitution, are still
    // unreadable: those can name anything at the moment they run.
    expect(
      policy.evaluate({ permission: 'bash', commands: ['cd .cio/tmp && rm -rf "$NOPE"/x'] })
        .approved
    ).toBe(false)
    expect(
      policy.evaluate({ permission: 'bash', commands: ['cd .cio/tmp && rm -rf "$(pwd)"/x'] })
        .approved
    ).toBe(false)
  })

  it('treats a package task run as the project’s own work, not a wrapper', () => {
    const scratch = resolve(projectRoot, '.cio')
    const policy = new PermissionPolicy({
      projectRoot,
      mode: 'auto_review',
      scratchPaths: [scratch]
    })

    // Staging a build in scratch and cleaning it up: the task is the project's
    // own script, which Auto Review already runs without a card on its own.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: [
          'cd .cio/tmp && S=stage && rm -rf "$S" && mkdir -p "$S" && cp -R ../../apps "$S"/ && (cd "$S" && bun run build 2>&1 | tail -8); rm -rf "$S"'
        ]
      })
    ).toMatchObject({ decision: 'auto_review', approved: true })
    expect(
      policy.evaluate({ permission: 'bash', commands: ['bun run build && rm -rf .cio/tmp/stage'] })
    ).toMatchObject({ decision: 'auto_review', approved: true })
    // Everything else an interpreter does is still a wrapper that disproves the
    // chain: inline code, a script file, and a task that deletes outside.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: ["cd .cio/tmp && rm -rf stage && bash -c 'rm -rf /'"]
      }).approved
    ).toBe(false)
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: ['cd .cio/tmp && rm -rf stage && bun .cio/tmp/stage/clean.ts']
      }).approved
    ).toBe(false)
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: ['cd .cio/tmp && bun run build && rm -rf /Users/me/Documents']
      }).approved
    ).toBe(false)
  })

  it('reads a destructive flag as belonging to its own command', () => {
    const scratch = resolve(projectRoot, '.cio')
    const policy = new PermissionPolicy({
      projectRoot,
      mode: 'auto_review',
      scratchPaths: [scratch]
    })

    // `--porcelain` on `git status` is not a recursive flag on the plain `rm -f`
    // earlier in the same line, and a cleanup that cannot be proven is still
    // not destructive work.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: [
          'rm -f .cio/tmp/scan/* 2>/dev/null; for d in ats co; do rm -f .cio/tmp/scan/$d/* 2>/dev/null; done; git status --porcelain | head -5'
        ]
      })
    ).toMatchObject({ decision: 'auto_review', approved: true })
    // The same line with a real recursive delete still asks when the target is
    // not something the policy can prove.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: ['rm -rf "$NOPE"/scan; git status --porcelain']
      }).approved
    ).toBe(false)
  })

  it('reads a delete on its own line as a destructive command', () => {
    const scratch = resolve(projectRoot, '.cio')
    const policy = new PermissionPolicy({
      projectRoot,
      mode: 'auto_review',
      scratchPaths: [scratch]
    })

    // A newline ends a command exactly as `;` does, so the delete on the second
    // line is not part of the first line's arguments and still asks.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: ['echo start\nrm -rf /Users/me/Documents/notes']
      })
    ).toMatchObject({ decision: 'ask', risk: 'critical' })
    expect(
      policy.evaluate({ permission: 'bash', commands: ['cd /Users/me/Downloads\nrm -rf build'] })
    ).toMatchObject({ decision: 'ask' })
    expect(
      policy.evaluate({ permission: 'bash', commands: ['echo start\ngit clean -fdx'] })
    ).toMatchObject({ decision: 'ask' })
    // The same delete separated by `;` asks the same way, so neither separator
    // is a way around the card.
    expect(
      policy.evaluate({ permission: 'bash', commands: ['echo start; rm -rf build'] }).approved
    ).toBe(false)
    // A confined delete written across lines keeps its card too: the proof
    // reads one command per line, so it proves nothing instead of guessing.
    expect(
      policy.evaluate({ permission: 'bash', commands: ['cd .cio/tmp\nrm -rf stage'] }).approved
    ).toBe(false)
  })

  it('does not read a backtick inside single quotes as a substitution', () => {
    const scratch = resolve(projectRoot, '.cio')
    const policy = new PermissionPolicy({
      projectRoot,
      mode: 'auto_review',
      scratchPaths: [scratch]
    })

    // The backticks name text in a `sed` expression, not a command to run, so a
    // chain that removes only its own scratch still proves.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: ["cd .cio && rm -rf tmp/stage && sed -i 's/`a`/b/' plan.md"]
      })
    ).toMatchObject({ decision: 'auto_review', approved: true })
    // Inside double quotes a backtick still substitutes, so nothing is proven.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: ['cd .cio && rm -rf tmp/stage && echo "`date`"']
      }).approved
    ).toBe(false)
    // A brace is live outside quotes, so brace expansion still keeps the card:
    // `tmp/{..,..}` names a directory the static token never shows.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: ['cd .cio && rm -rf tmp/{stage,other}']
      }).approved
    ).toBe(false)
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: ['cd .cio && rm -rf tmp/{..,x}']
      }).approved
    ).toBe(false)
    // The same brace inside single quotes is a name, not an expansion.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: ["cd .cio && rm -rf tmp/stage && echo '{a,b}'"]
      })
    ).toMatchObject({ decision: 'auto_review', approved: true })
  })

  it('reads a heredoc body as the data it is, unless the command can run it', () => {
    const scratch = resolve(projectRoot, '.cio')
    const policy = new PermissionPolicy({
      projectRoot,
      mode: 'auto_review',
      scratchPaths: [scratch]
    })

    // A note that quotes a delete as an example writes a file and removes
    // nothing. Nothing in the chain can run the body, so it is data, absolute
    // paths in it included.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: [
          "cat > .cio/tmp/notes.md <<'EOF'\n- example: rm -rf /Users/me/Documents\nEOF\ngit status --porcelain"
        ]
      })
    ).toMatchObject({ decision: 'auto_review', approved: true })
    // A tab-terminated body (`<<-`) is read the same way.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: [
          "cat > .cio/tmp/notes.md <<-'EOF'\nrm -rf /Users/me/Documents\n\tEOF\ngit status"
        ]
      })
    ).toMatchObject({ decision: 'auto_review', approved: true })
    // A delete the chain really runs still asks, body or no body.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: ["rm -rf /Users/me/Documents; cat > .cio/tmp/notes.md <<'EOF'\n- one\nEOF"]
      })
    ).toMatchObject({ decision: 'ask', risk: 'critical' })
    // Each way the body itself can become a program keeps the card: an
    // interpreter, a script run by path, and a script-named operand.
    for (const tail of ['sh .cio/tmp/notes.sh', './notes.mjs', 'node .cio/tmp/notes.js']) {
      expect(
        policy.evaluate({
          permission: 'bash',
          commands: [`cat > .cio/tmp/notes.sh <<'EOF'\nrm -rf /Users/me/Documents\nEOF\n${tail}`]
        })
      ).toMatchObject({ decision: 'ask' })
    }
    // A body piped into an interpreter is code, and an unterminated body is
    // unreadable, so neither is dropped from the scan.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: ["cat <<'EOF' | sh\nrm -rf /Users/me/Documents\nEOF"]
      })
    ).toMatchObject({ decision: 'ask' })
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: ["cat > .cio/tmp/notes.md <<'EOF'\nrm -rf /Users/me/Documents"]
      })
    ).toMatchObject({ decision: 'ask' })
  })

  it('proves a delete glob by the directory it enumerates', () => {
    const scratch = resolve(projectRoot, '.cio')
    const policy = new PermissionPolicy({
      projectRoot,
      mode: 'auto_review',
      scratchPaths: [scratch]
    })

    expect(
      policy.evaluate({ permission: 'bash', commands: ['rm -rf .cio/tmp/stage/packages/*/dist'] })
    ).toMatchObject({ decision: 'auto_review', approved: true })
    // A glob cannot climb out of the directory its prefix names, but a literal
    // `..` would, and a pattern rooted outside scratch enumerates there.
    expect(
      policy.evaluate({ permission: 'bash', commands: ['rm -rf .cio/tmp/stage/*/../../src'] })
        .approved
    ).toBe(false)
    expect(
      policy.evaluate({ permission: 'bash', commands: ['rm -rf /Users/me/project/*/dist'] })
        .approved
    ).toBe(false)
  })

  it('still asks when a scratch-rooted request can leave scratch', () => {
    const scratch = resolve(projectRoot, '.cio')
    const policy = new PermissionPolicy({
      projectRoot,
      mode: 'auto_review',
      scratchPaths: [scratch]
    })

    // Platform-owned folders inside scratch stay gated.
    expect(
      policy.evaluate({ permission: 'delete', path: '.cio/specs/login/spec.md' }).approved
    ).toBe(false)
    expect(
      policy.evaluate({ permission: 'bash', commands: ['rm -rf .cio/git/pr/12'] }).approved
    ).toBe(false)
    // Traversal, absolute paths, and another shell stay gated.
    expect(
      policy.evaluate({ permission: 'bash', commands: ['cd .cio/tmp && rm -rf ../../src'] })
        .approved
    ).toBe(false)
    expect(
      policy.evaluate({ permission: 'bash', commands: ['rm -rf /Users/me/Documents'] }).approved
    ).toBe(false)
    // A command that acts on its working directory is only scratch-confined once
    // the chain has entered scratch.
    expect(policy.evaluate({ permission: 'bash', commands: ['git clean -fdx'] }).approved).toBe(
      false
    )
    // A wrapper that evaluates another command cannot make a destructive request
    // scratch-confined, so the destructive permission itself still asks.
    expect(
      policy.evaluate({
        permission: 'delete',
        paths: ['.cio/tmp/pkg'],
        commands: ['bash -c "rm -rf pkg"']
      }).approved
    ).toBe(false)
  })

  it('never prompts for a destructive command confined to the session workspace', () => {
    const workspace = resolve('/workspace/assistant-cwd/abc')
    const policy = new PermissionPolicy({
      projectRoot: workspace,
      mode: 'auto_review',
      workspaceRoots: [workspace]
    })

    // An assistant staging a site inside its own workspace deletes the staged
    // tree and rebuilds it in one chain. Redirections and globs in the other
    // segments do not hide what the delete removes.
    expect(
      policy.evaluate({
        permission: 'bash',
        commands: [
          `cd ${workspace}/dispatch/site && rm -rf scratch/testsite && mkdir -p scratch/testsite/build && cp apply/static/*.txt scratch/testsite/static/ && printf '# placeholder\\n' > scratch/testsite/static/robots.txt`
        ]
      })
    ).toMatchObject({ decision: 'auto_review', approved: true })
  })

  it('still asks when a destructive command can leave the session workspace', () => {
    const workspace = resolve('/workspace/assistant-cwd/abc')
    const policy = new PermissionPolicy({
      projectRoot: workspace,
      mode: 'auto_review',
      workspaceRoots: [workspace]
    })

    expect(
      policy.evaluate({ permission: 'bash', commands: ['rm -rf /Users/me/Documents'] })
    ).toMatchObject({ decision: 'ask' })
    expect(
      policy.evaluate({ permission: 'bash', commands: ['cd /tmp && rm -rf build'] })
    ).toMatchObject({ decision: 'ask' })
    // A glob hides its targets.
    expect(policy.evaluate({ permission: 'bash', commands: ['rm -rf *'] })).toMatchObject({
      decision: 'ask'
    })
    // Wrappers evaluate another command, so nothing is proven.
    expect(
      policy.evaluate({ permission: 'bash', commands: [`bash -c 'ls && rm -rf scratch'`] })
    ).toMatchObject({ decision: 'ask' })
  })

  it('runs every operation in yolo mode under full_access, including home directory paths', () => {
    const policy = new PermissionPolicy({ projectRoot, mode: 'full_access', now: () => 1000 })

    expect(policy.evaluate({ permission: 'write-file', path: 'src/main.ts' })).toMatchObject({
      decision: 'full_access',
      approved: true,
      approval: { required: false }
    })
    expect(policy.evaluate({ permission: 'delete-file', paths: ['.git/config'] })).toMatchObject({
      decision: 'full_access',
      approved: true
    })
    expect(policy.evaluate({ permission: 'shell-exec', path: '/Users/me/.zshrc' })).toMatchObject({
      decision: 'full_access',
      approved: true,
      approval: { required: false }
    })
  })

  it('uses configurable approval expiry and records a ledger-ready decision for denied paths', () => {
    const policy = new PermissionPolicy({
      projectRoot,
      mode: 'auto_review',
      approvalTtlMs: 45_000,
      now: () => 1_000,
      protectedPathPatterns: ['internal-only.txt']
    })

    const result = policy.evaluate({
      permission: 'modify-settings',
      paths: ['internal-only.txt']
    })

    expect(result).toMatchObject({
      decision: 'ask',
      approved: false,
      risk: 'critical',
      approval: { required: true, expiresAt: 46_000 },
      ledger: {
        permission: '',
        decision: 'ask',
        risk: 'critical',
        scope: { projectRoot, paths: [resolve(projectRoot, 'internal-only.txt')] },
        expiresAt: 46_000
      }
    })
  })
})

describe('oven mode', () => {
  it('approves a protected .env read that full_access still asks about', () => {
    const request = { permission: 'bundled-pi-sensitive-files', paths: ['.env.local'] }
    const fullAccess = new PermissionPolicy({ projectRoot, mode: 'full_access' })
    const ovenMode = new PermissionPolicy({ projectRoot, mode: 'oven_mode' })

    // Full Access still honors the sensitive-file block list: the app's bundled
    // pi harness asks before touching a protected file in every other tier.
    expect(fullAccess.evaluate(request)).toMatchObject({
      decision: 'ask',
      approved: false,
      risk: 'critical',
      approval: { required: true }
    })
    expect(ovenMode.evaluate(request)).toMatchObject({
      decision: 'oven_mode',
      approved: true,
      risk: 'critical',
      approval: { required: false },
      ledger: { decision: 'oven_mode' }
    })
  })

  it('approves a protected .env write that full_access still asks about', () => {
    const fullAccess = new PermissionPolicy({ projectRoot, mode: 'full_access' })
    const ovenMode = new PermissionPolicy({ projectRoot, mode: 'oven_mode' })
    const write = { permission: 'bundled-pi-sensitive-files', path: 'config/.env' }

    expect(fullAccess.evaluate(write)).toMatchObject({ decision: 'ask', approved: false })
    expect(ovenMode.evaluate(write)).toMatchObject({
      decision: 'oven_mode',
      approved: true,
      approval: { required: false }
    })
  })

  it('never asks about a protected path pattern, even when one is supplied', () => {
    const policy = new PermissionPolicy({
      projectRoot,
      mode: 'oven_mode',
      now: () => 1000,
      protectedPathPatterns: ['internal-only.txt']
    })

    for (const path of [
      '.env',
      '.ssh/id_ed25519',
      '.git/config',
      'bun.lock',
      'internal-only.txt'
    ]) {
      expect(policy.evaluate({ permission: 'read', path })).toMatchObject({
        decision: 'oven_mode',
        approved: true,
        approval: { required: false }
      })
    }
    expect(policy.evaluate({ permission: 'delete-file', path: '.git/config' })).toMatchObject({
      decision: 'oven_mode',
      approved: true
    })
  })

  it('forces the workspace and restriction gates off even when they are passed in', () => {
    const workspace = resolve('/workspace/assistant-cwd/abc')
    const policy = new PermissionPolicy({
      projectRoot: workspace,
      mode: 'oven_mode',
      // Every protective option is supplied and must still be ignored: Oven Mode
      // approves everything on the remote machine it is working on.
      sensitiveFileProtectionEnabled: true,
      restrictToAllowed: true,
      allowedPaths: [resolve(workspace, 'attached.txt')],
      workspaceRoots: [workspace],
      scratchPaths: [workspace]
    })

    // File-System-OFF gating: an unattached read outside the thread's own files.
    expect(
      policy.evaluate({ permission: 'read', path: '/Users/me/Documents/notes.md' })
    ).toMatchObject({ decision: 'oven_mode', approved: true, approval: { required: false } })
    // The sensitive-file policy inside a workspace root and outside it alike.
    expect(
      policy.evaluate({ permission: 'bundled-pi-sensitive-files', paths: ['.env'] })
    ).toMatchObject({ decision: 'oven_mode', approved: true })
    // Workspace-root rules: a destructive command aimed outside the workspace.
    expect(
      policy.evaluate({ permission: 'bash', commands: ['rm -rf /Users/me/Documents'] })
    ).toMatchObject({ decision: 'oven_mode', approved: true, approval: { required: false } })
    // An unclassified tool, which Auto Review would always ask about.
    expect(
      policy.evaluate({ permission: 'tool-use', unclassifiedTool: 'cio_util_run' })
    ).toMatchObject({ decision: 'oven_mode', approved: true })
    // A shell command the policy cannot prove confined anywhere.
    expect(policy.evaluate({ permission: 'shell-exec', path: '/Users/me/.zshrc' })).toMatchObject({
      decision: 'oven_mode',
      approved: true,
      approval: { required: false }
    })
  })
})
