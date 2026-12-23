#!/usr/bin/env node
import { runStdioMcpServer } from "./server"

runStdioMcpServer({
  maxExtendDays: process.env.MAX_EXTEND_DAYS ? Number(process.env.MAX_EXTEND_DAYS) : 90,
})
