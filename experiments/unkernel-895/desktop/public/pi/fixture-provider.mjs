import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const request = "Update the LayerFS desktop fixture and run its test.";
const procedure = [
  {name: "read", arguments: {path: "pi-fixture.html"}},
  {name: "edit", arguments: {
    path: "pi-fixture.html",
    oldText: "LayerFS fixture: waiting",
    newText: "LayerFS fixture: Pi passed",
  }},
  {name: "bash", arguments: {command: "bash pi-fixture-test.sh"}},
];

function contentText(content) {
  if (typeof content === "string") return content;
  return content.filter(block => block.type === "text").map(block => block.text).join("");
}

function streamFixture(model, context) {
  const stream = createAssistantMessageEventStream();
  const latestRequest = context.messages.findLastIndex(message => message.role === "user");
  const user = context.messages[latestRequest];
  const results = context.messages.slice(latestRequest + 1).filter(message => message.role === "toolResult");
  const matches = user && contentText(user.content).trim() === request;
  let toolCall;
  let reply;
  if (!matches) {
    reply = "Fixture model accepts this prompt: " + request;
  } else if (results.some(result => result.isError)) {
    reply = "Fixture model stopped after a tool error. Inspect the tool result.";
  } else if (results.length < procedure.length) {
    toolCall = {type: "toolCall", id: "layerfs-pi-fixture-" + results.length, ...procedure[results.length]};
  } else {
    reply = "Fixture verified. Pi edited pi-fixture.html and ran pi-fixture-test.sh.";
  }
  const message = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0},
    },
    stopReason: toolCall ? "toolUse" : "stop",
    timestamp: Date.now(),
  };
  stream.push({type: "start", partial: message});
  if (toolCall) {
    message.content.push(toolCall);
    stream.push({type: "toolcall_end", contentIndex: 0, toolCall, partial: message});
  } else {
    message.content.push({type: "text", text: reply});
    stream.push({type: "text_delta", contentIndex: 0, delta: reply, partial: message});
    stream.push({type: "text_end", contentIndex: 0, content: reply, partial: message});
  }
  stream.push({type: "done", reason: message.stopReason, message});
  stream.end();
  return stream;
}

export default function register(pi) {
  pi.registerProvider("layerfs-fixture", {
    baseUrl: "http://127.0.0.1",
    api: "layerfs-fixture",
    apiKey: "local-fixture",
    models: [{
      id: "fixture", name: "LayerFS fixture model", reasoning: false, input: ["text"],
      cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}, contextWindow: 32768, maxTokens: 1024,
    }],
    streamSimple: streamFixture,
  });
}
