async function main() {
  const response = await fetch("http://127.0.0.1:8031/run", {
    method: "POST",
    headers: {
      Authorization: `Bearer 4zted2wykpxob1vl5r69nfqg3a7is0ju`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      task: "xin chào",
    }),
    signal: AbortSignal.timeout(180_000),
  });

  const data: unknown = await response.json();

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${JSON.stringify(data)}`);
  }

  console.dir(data, { depth: null });
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});