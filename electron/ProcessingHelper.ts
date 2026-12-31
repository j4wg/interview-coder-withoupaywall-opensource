// ProcessingHelper.ts
import fs from "node:fs"
import { ScreenshotHelper } from "./ScreenshotHelper"
import { IProcessingHelperDeps } from "./main"
import { BrowserWindow } from "electron"
import { configHelper } from "./ConfigHelper"
import { ClaudeResponse, ClaudeSession, isClaudeLoggedIn } from "./claudeCli"

export class ProcessingHelper {
  private deps: IProcessingHelperDeps
  private screenshotHelper: ScreenshotHelper
  private session: ClaudeSession | null = null
  private isProcessing = false

  constructor(deps: IProcessingHelperDeps) {
    this.deps = deps
    this.screenshotHelper = deps.getScreenshotHelper()
  }

  /**
   * Check the Claude Code login and, if usable, start a session ahead of the first request
   */
  public async checkClaudeLogin(): Promise<boolean> {
    const isLoggedIn = await isClaudeLoggedIn()
    if (isLoggedIn && !this.isProcessing) {
      this.getUnusedSession()
    }
    return isLoggedIn
  }

  private getUnusedSession(): ClaudeSession {
    const { model } = configHelper.loadConfig()
    if (!this.session || this.session.used || this.session.closed || this.session.model !== model) {
      this.session?.dispose()
      this.session = new ClaudeSession(model)
    }
    return this.session
  }

  private async waitForInitialization(
    mainWindow: BrowserWindow
  ): Promise<void> {
    let attempts = 0
    const maxAttempts = 50 // 5 seconds total

    while (attempts < maxAttempts) {
      const isInitialized = await mainWindow.webContents.executeJavaScript(
        "window.__IS_INITIALIZED__"
      )
      if (isInitialized) return
      await new Promise((resolve) => setTimeout(resolve, 100))
      attempts++
    }
    throw new Error("App failed to initialize after 5 seconds")
  }

  private async getCredits(): Promise<number> {
    const mainWindow = this.deps.getMainWindow()
    if (!mainWindow) return 999 // Unlimited credits in this version

    try {
      await this.waitForInitialization(mainWindow)
      return 999 // Always return sufficient credits to work
    } catch (error) {
      console.error("Error getting credits:", error)
      return 999 // Unlimited credits as fallback
    }
  }

  private async getLanguage(): Promise<string> {
    try {
      // Get language from config
      const config = configHelper.loadConfig();
      if (config.language) {
        return config.language;
      }
      
      // Fallback to window variable if config doesn't have language
      const mainWindow = this.deps.getMainWindow()
      if (mainWindow) {
        try {
          await this.waitForInitialization(mainWindow)
          const language = await mainWindow.webContents.executeJavaScript(
            "window.__LANGUAGE__"
          )

          if (
            typeof language === "string" &&
            language !== undefined &&
            language !== null
          ) {
            return language;
          }
        } catch (err) {
          console.warn("Could not get language from window", err);
        }
      }
      
      // Default fallback
      return "python";
    } catch (error) {
      console.error("Error getting language:", error)
      return "python"
    }
  }

  public async processScreenshots(): Promise<void> {
    const mainWindow = this.deps.getMainWindow()
    if (!mainWindow) return

    if (this.isProcessing) return

    const view = this.deps.getView()
    console.log("Processing screenshots in view:", view)

    if (view === "queue") {
      mainWindow.webContents.send(this.deps.PROCESSING_EVENTS.INITIAL_START)
      const screenshotQueue = this.screenshotHelper.getScreenshotQueue()
      console.log("Processing main queue screenshots:", screenshotQueue)
      
      // Check if the queue is empty
      if (!screenshotQueue || screenshotQueue.length === 0) {
        console.log("No screenshots found in queue");
        mainWindow.webContents.send(this.deps.PROCESSING_EVENTS.NO_SCREENSHOTS);
        return;
      }

      // Check that files actually exist
      const existingScreenshots = screenshotQueue.filter(path => fs.existsSync(path));
      if (existingScreenshots.length === 0) {
        console.log("Screenshot files don't exist on disk");
        mainWindow.webContents.send(this.deps.PROCESSING_EVENTS.NO_SCREENSHOTS);
        return;
      }

      const session = this.getUnusedSession()
      this.isProcessing = true
      try {
        const screenshots = await Promise.all(
          existingScreenshots.map(async (path) => {
            try {
              return {
                path,
                preview: await this.screenshotHelper.getImagePreview(path),
                data: fs.readFileSync(path).toString('base64')
              };
            } catch (err) {
              console.error(`Error reading screenshot ${path}:`, err);
              return null;
            }
          })
        )

        // Filter out any nulls from failed screenshots
        const validScreenshots = screenshots.filter(Boolean);
        
        if (validScreenshots.length === 0) {
          throw new Error("Failed to load screenshot data");
        }

        const solution = await this.solve(
          session,
          validScreenshots.map((screenshot) => screenshot.data)
        )

        // Clear any existing extra screenshots before transitioning to solutions view
        this.screenshotHelper.clearExtraScreenshotQueue()

        const problemInfo = {
          problem_statement: solution.problem_statement,
          constraints: solution.constraints,
          example_input: solution.example_input,
          example_output: solution.example_output
        }
        this.deps.setProblemInfo(problemInfo)
        mainWindow.webContents.send(
          this.deps.PROCESSING_EVENTS.PROBLEM_EXTRACTED,
          problemInfo
        )

        // Only set view to solutions if processing succeeded
        console.log("Setting view to solutions after successful processing")
        mainWindow.webContents.send(
          this.deps.PROCESSING_EVENTS.SOLUTION_SUCCESS,
          solution
        )
        this.deps.setView("solutions")
      } catch (error: any) {
        // A reset replaced the session, so nobody is waiting for this result
        if (this.session !== session) return

        console.error("Processing error:", error)
        mainWindow.webContents.send(
          this.deps.PROCESSING_EVENTS.INITIAL_SOLUTION_ERROR,
          error.message
        )
        // Reset view back to queue on error
        console.log("Resetting view to queue due to error")
        this.deps.setView("queue")
        await this.notifyIfLoggedOut(mainWindow)
      } finally {
        if (this.session === session) this.isProcessing = false
      }
    } else {
      // view == 'solutions'
      const extraScreenshotQueue =
        this.screenshotHelper.getExtraScreenshotQueue()
      console.log("Processing extra queue screenshots:", extraScreenshotQueue)
      
      // Check if the extra queue is empty
      if (!extraScreenshotQueue || extraScreenshotQueue.length === 0) {
        console.log("No extra screenshots found in queue");
        mainWindow.webContents.send(this.deps.PROCESSING_EVENTS.NO_SCREENSHOTS);
        
        return;
      }

      // Check that files actually exist
      const existingExtraScreenshots = extraScreenshotQueue.filter(path => fs.existsSync(path));
      if (existingExtraScreenshots.length === 0) {
        console.log("Extra screenshot files don't exist on disk");
        mainWindow.webContents.send(this.deps.PROCESSING_EVENTS.NO_SCREENSHOTS);
        return;
      }
      
      mainWindow.webContents.send(this.deps.PROCESSING_EVENTS.DEBUG_START)

      // The session that solved the problem already has its screenshots and solution
      const session =
        this.session && !this.session.closed ? this.session : this.getUnusedSession()
      this.isProcessing = true

      try {
        const screenshots = await Promise.all(
          existingExtraScreenshots.map(async (path) => {
            try {
              if (!fs.existsSync(path)) {
                console.warn(`Screenshot file does not exist: ${path}`);
                return null;
              }
              
              return {
                path,
                preview: await this.screenshotHelper.getImagePreview(path),
                data: fs.readFileSync(path).toString('base64')
              };
            } catch (err) {
              console.error(`Error reading screenshot ${path}:`, err);
              return null;
            }
          })
        )
        
        // Filter out any nulls from failed screenshots
        const validScreenshots = screenshots.filter(Boolean);
        
        if (validScreenshots.length === 0) {
          throw new Error("Failed to load screenshot data for debugging");
        }
        
        const debugResult = await this.debug(
          session,
          validScreenshots.map((screenshot) => screenshot.data)
        )

        this.deps.setHasDebugged(true)
        mainWindow.webContents.send(
          this.deps.PROCESSING_EVENTS.DEBUG_SUCCESS,
          debugResult
        )
      } catch (error: any) {
        if (this.session !== session) return

        console.error("Debug processing error:", error)
        mainWindow.webContents.send(
          this.deps.PROCESSING_EVENTS.DEBUG_ERROR,
          error.message
        )
        await this.notifyIfLoggedOut(mainWindow)
      } finally {
        if (this.session === session) this.isProcessing = false
      }
    }
  }

  private async notifyIfLoggedOut(mainWindow: BrowserWindow): Promise<void> {
    if (!(await isClaudeLoggedIn())) {
      mainWindow.webContents.send(this.deps.PROCESSING_EVENTS.CLAUDE_LOGIN_REQUIRED)
    }
  }

  private async solve(session: ClaudeSession, images: string[]): Promise<ClaudeResponse> {
    const language = await this.getLanguage()
    const solution = await session.ask(
      `Extract the coding problem from these screenshots, then solve it in ${language}.

Fill in problem_statement, constraints, example_input and example_output from the screenshots. If they do not show a coding problem, leave problem_statement out.

Your solution should be efficient, well-commented, and handle edge cases. Leave debug_analysis out.`,
      images
    )
    if (!solution.problem_statement) {
      throw new Error("No coding problem found. Please try again with clearer screenshots.")
    }
    return solution
  }

  private async debug(session: ClaudeSession, images: string[]): Promise<ClaudeResponse> {
    const problemInfo = this.deps.getProblemInfo()
    if (!problemInfo) {
      throw new Error("No problem info available")
    }

    const language = await this.getLanguage()
    const result = await session.ask(
      `I'm solving this coding problem: "${problemInfo.problem_statement}" in ${language}. I need help with debugging or improving my solution. These screenshots show my code, error messages, incorrect outputs, or test cases.

Put the full corrected code in code, and leave the problem fields out. Write debug_analysis in exactly this structure:
### Issues Identified
- List each issue as a bullet point with clear explanation

### Specific Improvements and Corrections
- List specific code changes needed as bullet points

### Optimizations
- List any performance optimizations if applicable

### Explanation of Changes Needed
Here provide a clear explanation of why the changes are needed

### Key Points
- Summary bullet points of the most important takeaways`,
      images
    )
    if (!result.debug_analysis) {
      throw new Error("Claude returned no debug analysis. Please try again.")
    }
    return result
  }

  public cancelOngoingRequests(): void {
    const wasCancelled = this.isProcessing

    // Drop the finished or abandoned conversation so the next problem starts clean
    if (this.session && (this.isProcessing || this.session.used)) {
      this.session.dispose()
      this.isProcessing = false
      this.getUnusedSession()
    }

    this.deps.setHasDebugged(false)

    this.deps.setProblemInfo(null)

    const mainWindow = this.deps.getMainWindow()
    if (wasCancelled && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(this.deps.PROCESSING_EVENTS.NO_SCREENSHOTS)
    }
  }
}
