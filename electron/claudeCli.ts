// claudeCli.ts
import { ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const REQUEST_TIMEOUT_MS = 180000

const SYSTEM_PROMPT =
  "You are an expert coding interview assistant. Provide clear, optimal solutions with detailed explanations."

// --json-schema is fixed for the life of the process, so solve and debug turns share one shape.
const text = (description: string) => ({ type: "string", description })
const RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    problem_statement: text("The full problem statement. Only when extracting a problem from screenshots."),
    constraints: text("The problem's constraints. Only when extracting a problem."),
    example_input: text("Only when extracting a problem."),
    example_output: text("Only when extracting a problem."),
    code: text("Complete source code, without markdown fences"),
    thoughts: {
      type: "array",
      items: { type: "string" },
      description: "Key insights and reasoning, one per item"
    },
    time_complexity: text("O(X) followed by an explanation of at least 2 sentences"),
    space_complexity: text("O(X) followed by an explanation of at least 2 sentences"),
    debug_analysis: text("Markdown analysis. Only when debugging.")
  },
  required: ["code", "thoughts", "time_complexity", "space_complexity"]
}

interface CliMessage {
  type: string
  subtype?: string
  is_error?: boolean
  result?: string
  structured_output?: ClaudeResponse
}

export interface ClaudeResponse {
  problem_statement?: string
  constraints?: string
  example_input?: string
  example_output?: string
  code: string
  thoughts: string[]
  time_complexity: string
  space_complexity: string
  debug_analysis?: string
}

// Apps launched from the GUI often lack the shell's PATH, and on Windows npm only puts a
// .cmd shim on PATH, which cannot be spawned without a shell.
function findClaude(): string {
  const isWindows = process.platform === "win32"
  const dirs = [
    ...(process.env.PATH || "").split(path.delimiter).filter(Boolean),
    path.join(os.homedir(), ".local", "bin"),
    ...(isWindows
      ? [path.join(os.homedir(), "AppData", "Roaming", "npm")]
      : ["/opt/homebrew/bin", "/usr/local/bin"])
  ]
  const names = isWindows
    ? ["claude.exe", "node_modules/@anthropic-ai/claude-code/bin/claude.exe"]
    : ["claude"]
  const candidates = dirs.flatMap((dir) => names.map((name) => path.join(dir, name)))
  return candidates.find((candidate) => fs.existsSync(candidate)) || "claude"
}

// A stray API key or a parent Claude Code session must not change which login is used.
function claudeEnv(): typeof process.env {
  const keep = ["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN"]
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => keep.includes(key) || !/^(CLAUDE|ANTHROPIC)/i.test(key)
    )
  )
}

export function isClaudeLoggedIn(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      findClaude(),
      ["auth", "status"],
      { env: claudeEnv(), windowsHide: true, timeout: 15000 },
      (_error, stdout) => {
        try {
          resolve(JSON.parse(stdout).loggedIn === true)
        } catch {
          resolve(false)
        }
      }
    )
  })
}

/** One headless Claude Code process, holding the conversation for a single problem. */
export class ClaudeSession {
  public used = false
  public closed: Error | null = null
  private child: ChildProcessWithoutNullStreams
  private pending: {
    resolve: (response: ClaudeResponse) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  } | null = null

  constructor(public readonly model: string) {
    this.child = spawn(
      findClaude(),
      [
        "-p",
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--verbose",
        "--model", model,
        "--tools", "",
        "--safe-mode",
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--no-session-persistence",
        "--system-prompt", SYSTEM_PROMPT,
        "--json-schema", JSON.stringify(RESPONSE_SCHEMA)
      ],
      { cwd: os.tmpdir(), env: claudeEnv(), windowsHide: true }
    )

    let stdout = ""
    let stderr = ""
    this.child.stdout.setEncoding("utf8")
    this.child.stderr.setEncoding("utf8")
    this.child.stdout.on("data", (chunk: string) => {
      const lines = (stdout + chunk).split("\n")
      stdout = lines.pop() ?? ""
      lines.filter((line) => line.startsWith("{")).forEach((line) => this.handleMessage(JSON.parse(line)))
    })
    this.child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-500)
    })
    // Write failures also surface as "close", which carries the useful message.
    this.child.stdin.on("error", () => {})
    this.child.on("error", (error) => this.close(error))
    this.child.on("close", (code) =>
      this.close(new Error(stderr.trim() || `Claude Code exited unexpectedly (code ${code})`))
    )
  }

  public ask(prompt: string, images: string[]): Promise<ClaudeResponse> {
    if (this.closed) return Promise.reject(this.closed)
    this.used = true

    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.dispose(new Error("Claude took too long to respond. Please try again.")),
        REQUEST_TIMEOUT_MS
      )
      this.pending = { resolve, reject, timer }

      const content = [
        { type: "text", text: prompt },
        ...images.map((data) => ({
          type: "image",
          source: { type: "base64", media_type: "image/png", data }
        }))
      ]
      this.child.stdin.write(
        JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n"
      )
    })
  }

  public dispose(reason = new Error("Processing was canceled by the user.")): void {
    this.close(reason)
    this.child.kill()
  }

  private handleMessage(message: CliMessage): void {
    if (message.type !== "result" || !this.pending) return
    const { resolve, reject, timer } = this.pending
    this.pending = null
    clearTimeout(timer)
    if (message.structured_output && !message.is_error) {
      resolve(message.structured_output)
    } else {
      reject(new Error(message.result || `Claude returned no solution (${message.subtype})`))
    }
  }

  private close(reason: Error): void {
    if (this.closed) return
    this.closed = reason
    if (this.pending) {
      clearTimeout(this.pending.timer)
      this.pending.reject(reason)
      this.pending = null
    }
  }
}
