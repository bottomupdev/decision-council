# Security policy

Use GitHub's private vulnerability reporting under the **Security** tab when it is enabled for the repository. If that option is unavailable, start a discussion asking for a private reporting channel, without sharing any vulnerability details. Include the app version or commit, the affected flow, and steps using synthetic data. Keep API keys, PATs, private evidence, and report exports out of public discussions.

- The app listens on `127.0.0.1` and uses a one-time code to establish a browser session.
- On Windows, saved API keys and GitHub PATs use DPAPI protection for the current account. On macOS and Linux, settings entered in the UI stay in the current process. Model API keys can also come from environment variables on all three platforms; GitHub PATs, including the Ledger's, are entered only in Settings.
- Treat report exports and a full GitHub Ledger as private if their inputs include private evidence. The [privacy section](README.md#privacy-and-storage) lists data destinations.

For maintainers, GitHub describes how to [enable private vulnerability reporting](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/configure-vulnerability-reporting).
