import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRunFiles } from "../src/files.js";

for (const name of ["../x", "../x.txt", ".env", "a/b.txt", "a\\b.txt", "NUL.txt", "file.", "file\n"]) {
  test(`rejects unsafe file name ${JSON.stringify(name)}`, () => {
    assert.equal(parseRunFiles([{ name, content: "" }]).ok, false);
  });
}

test("rejects repeated names and names differing only by case", () => {
  const file = { name: "a", content: "" };
  assert.equal(parseRunFiles([file, file]).ok, false);
  assert.equal(parseRunFiles([file, { ...file, name: "A" }]).ok, false);
});

test("rejects a malformed payload, encoding or base64 content", () => {
  assert.equal(parseRunFiles(null).ok, false);
  assert.equal(parseRunFiles([{ name: "a", content: 3 }]).ok, false);
  assert.equal(parseRunFiles([{ name: "a", content: "", encoding: "hex" }]).ok, false);
  for (const content of ["***=", "YQ=", "YR==", "YQ==\n", "--__"]) {
    assert.equal(parseRunFiles([{ name: "a", content, encoding: "base64" }]).ok, false);
  }
});

test("accepts omitted files, UTF-8 by default, and canonical base64", () => {
  const files = [
    { name: "readme.txt", content: "Bóc tách" },
    { name: "bytes.bin", content: "AP+A", encoding: "base64" },
    { name: "empty", content: "", encoding: "base64" },
    { name: "padded", content: "YQ==", encoding: "base64" },
  ];
  assert.deepEqual(parseRunFiles(undefined), { ok: true, files: [] });
  assert.deepEqual(parseRunFiles(files), { ok: true, files });
});

test("limits the number of files to ten", () => {
  const files = Array.from({ length: 11 }, (_, i) => ({ name: `file-${i}`, content: "" }));
  assert.equal(parseRunFiles(files.slice(0, 10)).ok, true);
  assert.equal(parseRunFiles(files).ok, false);
});

test("limits the combined decoded byte size to 20 MiB", () => {
  const utf8 = { name: "text", content: "é".repeat(9 * 1024 * 1024) };
  const base64 = { name: "binary", content: Buffer.alloc(2 * 1024 * 1024).toString("base64"), encoding: "base64" };
  assert.equal(parseRunFiles([utf8, base64]).ok, true);
  assert.equal(parseRunFiles([utf8, base64, { name: "extra", content: "x" }]).ok, false);
});
