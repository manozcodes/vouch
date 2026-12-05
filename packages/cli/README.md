# @vouchdev/cli

**Every agent change, vouched for.** You write down what a change should do (an Intent Contract). You or any agent does the work. Vouch checks the result on its own and gives you a Proof Packet: which requirements a test actually proves, what could break, and whether it can merge.

```bash
npm install -g @vouchdev/cli
vouch doctor                                   # is this machine and repo ready? (no model calls)
vouch init                                     # set up .vouch/ in your project
vouch new --title "Let support refund single items"
vouch verify                                   # after the agent's done
```

Needs Node.js 20+, git, and one way to reach Claude: `ANTHROPIC_API_KEY`, `ant auth login`, or your own Claude plan with `--backend claude-code`.

Also: `vouch hook install` (Claude Code and Cursor can't say "done" until Vouch agrees), `vouch mcp` (for any MCP agent), `vouch init --action` (a Proof Packet on every pull request), `vouch rank` (best of several attempts), `vouch verify --run` (run your checks and test your tests with deliberate bugs).

Docs, workflows and source: https://github.com/manozcodes/vouch
