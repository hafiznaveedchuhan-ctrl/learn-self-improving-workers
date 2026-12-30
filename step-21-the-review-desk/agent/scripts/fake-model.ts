// Runs the host with a stand-in for the model (stand-in.ts). For trying the whole system on this computer.
// Its runs say "stand-in, not a model".
//   npm run dev:fake                    a careful stand-in
//   npm run dev:fake -- --forgetful     it leaves out one document until the outer loop tells it
//   npm run dev:fake -- --hasty --count-tokens     and it guesses tokens from the length of the texts, for a trial of the cost reports
import { createServer } from "node:http";
import { guessedTokens, STAND_INS, standInReply, type Message } from "./stand-in.ts";

const PORT = 8790;
const countTokens = process.argv.includes("--count-tokens");
const kind = STAND_INS.find((k) => process.argv.includes(`--${k}`)) ?? "careful";
let calls = 0;
createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  const { messages, tools = [] } = JSON.parse(body) as { messages: Message[]; tools?: { function: { name: string } }[] };
  const next = standInReply(kind, messages, tools.map((t) => t.function.name));
  const n = ++calls;
  const message = { content: null, tool_calls: next.map(([name, input], i) => ({ id: `call_${n}_${i}`, function: { name, arguments: JSON.stringify(input) } })) };
  response.writeHead(200, { "content-type": "application/json", "x-request-id": `stand-in-${n}` });
  response.end(JSON.stringify({ id: `stand-in-${n}`, choices: [{ finish_reason: "tool_calls", message }], usage: { prompt_tokens: countTokens ? guessedTokens(body) : 0, completion_tokens: countTokens ? guessedTokens(JSON.stringify(next)) : 0 } }));
}).listen(PORT, "localhost");

process.env.FAKE_MODEL_URL = `http://localhost:${PORT}`;
process.env.GROQ_API_KEY = "no-key-is-needed-for-the-stand-in";
await import("./dev.ts");
