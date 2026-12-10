// In-memory stand-in for the part of the Anthropic SDK that
// src/modules/menuImports/menuReader.js uses. Pass it to setMenuReaderClient.
// Nothing here touches the network.
//
//   const fake = createFakeClaude();
//   fake.replyWith({ items: [...] });   // what Claude reads off the menu next
//   fake.refuseNext();                  // the next read ends with stop_reason "refusal"
//   fake.failNext();                    // the next read throws as the SDK does on an API error
//   fake.hold();                        // reads wait until fake.release()
//   fake.calls;                         // [params, ...] for every request sent

export const createFakeClaude = () => {
  let reply = { items: [] };
  let next = null;
  let gate = null;
  const calls = [];

  const message = (body) => ({
    id: `msg_${calls.length}`,
    type: "message",
    role: "assistant",
    model: calls.at(-1)?.model,
    content: [{ type: "thinking", thinking: "", signature: "sig" }, { type: "text", text: JSON.stringify(body) }],
    stop_reason: "end_turn",
    stop_details: null,
    usage: { input_tokens: 1000, output_tokens: 200 },
  });

  const answer = async () => {
    if (gate) await gate.promise;
    const outcome = next;
    next = null;
    if (outcome === "fail") {
      const error = new Error("529 overloaded_error");
      error.status = 529;
      throw error;
    }
    if (outcome === "refuse") {
      return { ...message({}), content: [], stop_reason: "refusal", stop_details: { type: "refusal", category: null } };
    }
    return message(reply);
  };

  return {
    calls,
    beta: {
      messages: {
        stream: (params) => {
          calls.push(params);
          const final = answer();
          // Callers that never ask for the message must not leave a rejection unhandled.
          final.catch(() => {});
          return { finalMessage: () => final };
        },
      },
    },
    replyWith: (body) => {
      reply = body;
    },
    refuseNext: () => {
      next = "refuse";
    },
    failNext: () => {
      next = "fail";
    },
    hold: () => {
      let release;
      const promise = new Promise((resolve) => {
        release = resolve;
      });
      gate = { promise, release };
    },
    release: () => {
      gate?.release();
      gate = null;
    },
  };
};
