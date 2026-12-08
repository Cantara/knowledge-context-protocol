package no.cantara.kcp.mcp;

import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/**
 * RFC-0032 S3 detached signature envelope: strict JSON parsing of a {@code <manifest>.sig}
 * file, independent of any registry or allowlist. {@link #parse} implements S3.3's
 * malformed-envelope rules and S6.2's {@code additional_signatures} shape rules.
 *
 * This is a hand-written, purpose-built JSON parser rather than a general-purpose one on
 * top of a JSON library, for two reasons specific to this envelope:
 *
 * <ul>
 *   <li>Two of S3.3's rules -- rejecting a byte-order mark (rule 2) and rejecting a
 *       repeated member name (rule 5) -- are exactly the defaults most JSON libraries
 *       (including the one already on this project's classpath) do NOT apply: a BOM is
 *       commonly stripped silently, and a repeated key is commonly resolved to "last one
 *       wins" by the underlying map, which is precisely the divergent behaviour RFC-0032
 *       S1.3/Appendix A found across all four existing verifiers and S9.1 "Question 7"
 *       decided must become {@code failed} everywhere.</li>
 *   <li>S3.2 requires that any OTHER top-level member be ignored "whatever its JSON
 *       type", and that ignoring it "must not change the result" -- so an ignored
 *       member's own nested content must NOT be held to the strict rules (e.g. a
 *       duplicate key inside an ignored member's own nested object is fine). A
 *       general-purpose parse-to-tree call cannot easily apply strict rules at exactly
 *       one level and lenient rules one level down inside an ignored subtree.</li>
 * </ul>
 *
 * Only RFC 8259 JSON is accepted (rule 3: "A verifier MUST parse the envelope with a JSON
 * parser, not a YAML parser") -- this is what closes the "YAML syntax accepted" and
 * "byte-order-mark accepted" gaps RFC-0032 Appendix A found in this bridge (rows R12, R18).
 */
final class KcpSignatureEnvelope {

    private KcpSignatureEnvelope() {}

    /** RFC-0032 S3.3 rule 1. */
    static final int MAX_BYTES = 65_536;

    /** RFC-0032 S6.2 rule 2. */
    static final int MAX_ADDITIONAL_SIGNATURES = 4;

    private static final Set<String> SIGNATURE_MEMBERS = Set.of("key_id", "algorithm", "public_key", "signature");

    /** One signature candidate: the top-level signature, or one element of
     *  {@code additional_signatures} (RFC-0032 S3.2, S6.2). */
    record Candidate(String keyId, String algorithm, String publicKeyB64, String signatureB64) {}

    /** A well-formed envelope: the top-level candidate plus zero or more additional ones,
     *  in envelope order (RFC-0032 S5.1, S5.4 "envelope order with the top level first"). */
    record ParsedEnvelope(Candidate top, List<Candidate> additional) {}

    /** Thrown for anything that makes the envelope malformed under RFC-0032 S3.3/S6.2.
     *  A caller MUST catch this (and never let a parser exception otherwise escape) and
     *  treat it as tier FAILED -- S3.3: "A verifier MUST reach [malformed] without raising
     *  an unhandled error." */
    static final class Malformed extends RuntimeException {
        Malformed(String reason) {
            super(reason);
        }
    }

    static ParsedEnvelope parse(byte[] raw) {
        if (raw.length > MAX_BYTES) {
            throw new Malformed("envelope exceeds " + MAX_BYTES + " bytes");
        }

        String text;
        try {
            text = StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(raw))
                    .toString();
        } catch (CharacterCodingException e) {
            throw new Malformed("not valid UTF-8");
        }
        if (!text.isEmpty() && text.charAt(0) == '﻿') {
            throw new Malformed("starts with a byte order mark");
        }

        Cursor c = new Cursor(text);
        c.skipWs();
        if (c.peekOrEof() != '{') {
            // Covers both "not valid JSON" (rule 3, e.g. the raw-base64 profile, YAML
            // syntax, an empty file) and "valid JSON but not an object" (rule 4, e.g.
            // `null` or `[]`) -- both are malformed either way, so this single check
            // short-circuits both without needing a full generic-value parse of a root
            // that cannot be well-formed regardless.
            throw new Malformed("the envelope is not a JSON object");
        }

        TopLevel topLevel = parseTopLevelObject(c);
        c.skipWs();
        if (!c.atEnd()) {
            throw new Malformed("content after the JSON value");
        }

        if (topLevel.keyId == null) {
            throw new Malformed("key_id is absent or not a string");
        }
        if (topLevel.keyId.isEmpty()) {
            throw new Malformed("key_id is the empty string");
        }
        if (topLevel.algorithm == null) {
            throw new Malformed("algorithm is absent or not a string");
        }
        if (topLevel.publicKey == null) {
            throw new Malformed("public_key is absent or not a string");
        }
        if (topLevel.signature == null) {
            throw new Malformed("signature is absent or not a string");
        }
        if (!KcpSignatureRegistry.isCanonicalBase64(topLevel.publicKey)) {
            throw new Malformed("public_key is not canonical base64");
        }
        if (!KcpSignatureRegistry.isCanonicalBase64(topLevel.signature)) {
            throw new Malformed("signature is not canonical base64");
        }

        List<Candidate> additional = List.of();
        // RFC-0032 S6.2, final sentence: "An empty array is permitted and is the same as
        // an absent member." That applies before rule 1 (and every other S6.2 rule) is
        // evaluated, so a present-but-empty additional_signatures array must be treated
        // as absent -- including skipping rule 1's top-level-algorithm check -- rather
        // than evaluated against it.
        if (topLevel.additionalSignatures != null && !topLevel.additionalSignatures.isEmpty()) {
            // RFC-0032 S6.2 rule 1.
            if (!"EdDSA".equals(topLevel.algorithm)) {
                throw new Malformed("additional_signatures present under a non-EdDSA top-level algorithm");
            }
            additional = topLevel.additionalSignatures;
        }

        Candidate top = new Candidate(topLevel.keyId, topLevel.algorithm, topLevel.publicKey, topLevel.signature);
        return new ParsedEnvelope(top, additional);
    }

    /** Mutable accumulator for the single pass over the top-level object; JSON object
     *  members are unordered, so {@code additional_signatures} may be seen before
     *  {@code algorithm} -- all required-field and cross-field checks happen after the
     *  whole object has been read (see {@link #parse}). */
    private static final class TopLevel {
        String keyId;
        String algorithm;
        String publicKey;
        String signature;
        List<Candidate> additionalSignatures; // null => absent
    }

    private static TopLevel parseTopLevelObject(Cursor c) {
        TopLevel t = new TopLevel();
        Set<String> seen = new LinkedHashSet<>();
        c.expect('{');
        c.skipWs();
        if (c.peekOrEof() == '}') {
            c.advance();
            return t;
        }
        while (true) {
            c.skipWs();
            String key = c.parseJsonString();
            // RFC-0032 S3.3 rule 5: ANY repeated top-level member name, known or unknown.
            if (!seen.add(key)) {
                throw new Malformed("duplicate member name: " + key);
            }
            c.skipWs();
            c.expect(':');
            c.skipWs();
            switch (key) {
                case "key_id" -> t.keyId = c.parseStringValueStrict("key_id");
                case "algorithm" -> t.algorithm = c.parseStringValueStrict("algorithm");
                case "public_key" -> t.publicKey = c.parseStringValueStrict("public_key");
                case "signature" -> t.signature = c.parseStringValueStrict("signature");
                case "additional_signatures" -> t.additionalSignatures = parseAdditionalSignatures(c);
                default -> c.skipValue(); // RFC-0032 S3.2: ignored, whatever its JSON type.
            }
            c.skipWs();
            char next = c.next();
            if (next == ',') {
                continue;
            }
            if (next == '}') {
                break;
            }
            throw new Malformed("expected ',' or '}' in object");
        }
        return t;
    }

    /** RFC-0032 S6.2 rules 2-5 (rule 1 is checked by the caller once {@code algorithm} is
     *  known). Max-element checking happens as elements are parsed so a pathological huge
     *  array does not have to be fully parsed before being rejected on count alone. */
    private static List<Candidate> parseAdditionalSignatures(Cursor c) {
        c.skipWs();
        if (c.peekOrEof() != '[') {
            throw new Malformed("additional_signatures is not an array");
        }
        c.advance();
        List<Candidate> out = new ArrayList<>();
        c.skipWs();
        if (c.peekOrEof() == ']') {
            c.advance();
            return out;
        }
        while (true) {
            c.skipWs();
            if (c.peekOrEof() != '{') {
                throw new Malformed("additional_signatures element is not a JSON object");
            }
            out.add(parseAdditionalElement(c));
            if (out.size() > MAX_ADDITIONAL_SIGNATURES) {
                throw new Malformed("more than " + MAX_ADDITIONAL_SIGNATURES + " additional signatures");
            }
            c.skipWs();
            char next = c.next();
            if (next == ',') {
                continue;
            }
            if (next == ']') {
                break;
            }
            throw new Malformed("expected ',' or ']' in additional_signatures");
        }
        return out;
    }

    private static Candidate parseAdditionalElement(Cursor c) {
        c.expect('{');
        String keyId = null;
        String algorithm = null;
        String publicKey = null;
        String signature = null;
        Set<String> seen = new LinkedHashSet<>();
        c.skipWs();
        if (c.peekOrEof() != '}') {
            while (true) {
                c.skipWs();
                String key = c.parseJsonString();
                // RFC-0032 S6.2 rule 4: no member other than the four allowed (this also
                // rejects a nested `additional_signatures` -- "there is no nesting" -- since
                // that name is not one of the four).
                if (!SIGNATURE_MEMBERS.contains(key)) {
                    throw new Malformed("additional_signatures element has a disallowed member: " + key);
                }
                // RFC-0032 S6.2 rule 5: a repeated member name within one element.
                if (!seen.add(key)) {
                    throw new Malformed("additional_signatures element has duplicate member: " + key);
                }
                c.skipWs();
                c.expect(':');
                c.skipWs();
                String value = c.parseStringValueStrict(key);
                switch (key) {
                    case "key_id" -> keyId = value;
                    case "algorithm" -> algorithm = value;
                    case "public_key" -> publicKey = value;
                    case "signature" -> signature = value;
                    default -> throw new IllegalStateException("unreachable: " + key);
                }
                c.skipWs();
                char next = c.next();
                if (next == ',') {
                    continue;
                }
                if (next == '}') {
                    break;
                }
                throw new Malformed("expected ',' or '}' in additional_signatures element");
            }
        } else {
            c.advance();
        }
        // RFC-0032 S6.2 rule 4: lacks one of the four required members.
        if (keyId == null || algorithm == null || publicKey == null || signature == null) {
            throw new Malformed("additional_signatures element missing a required member");
        }
        // RFC-0032 S6.2 rule 5: empty key_id, or public_key/signature not canonical base64.
        if (keyId.isEmpty()) {
            throw new Malformed("additional_signatures element has empty key_id");
        }
        if (!KcpSignatureRegistry.isCanonicalBase64(publicKey)) {
            throw new Malformed("additional_signatures element public_key is not canonical base64");
        }
        if (!KcpSignatureRegistry.isCanonicalBase64(signature)) {
            throw new Malformed("additional_signatures element signature is not canonical base64");
        }
        return new Candidate(keyId, algorithm, publicKey, signature);
    }

    // ---- minimal RFC 8259 cursor-based parser, scoped to exactly this grammar ----------

    private static final class Cursor {
        private final String s;
        private int i = 0;

        /** Recursion-depth guard for {@link #skipValue}/{@link #skipObject}/
         *  {@link #skipArray}, the only mutually recursive descent in this parser (used
         *  for ignored top-level members, RFC-0032 S3.2). Without a bound, a crafted
         *  envelope well within the {@link #MAX_BYTES} size cap can nest an ignored
         *  member's value deeply enough to exhaust the JVM call stack with an uncaught
         *  {@code StackOverflowError} -- a {@code java.lang.Error}, not a
         *  {@link Malformed}, so it would otherwise escape every caller's
         *  {@code catch (Malformed e)} / {@code catch (Exception e)} and crash the
         *  serving path instead of resolving to tier FAILED as S3.3 requires ("a
         *  verifier MUST reach [malformed] without raising an unhandled error"). This
         *  bound is far below what any well-under-64KB-input recursion could reach, so it
         *  rejects only pathological input, never a realistic envelope. */
        private static final int MAX_SKIP_DEPTH = 500;
        private int skipDepth = 0;

        Cursor(String s) {
            this.s = s;
        }

        boolean atEnd() {
            return i >= s.length();
        }

        /** -1 at end of input, else the current character (never consumed). */
        int peekOrEof() {
            return atEnd() ? -1 : s.charAt(i);
        }

        char next() {
            if (atEnd()) {
                throw new Malformed("unexpected end of input");
            }
            return s.charAt(i++);
        }

        void advance() {
            i++;
        }

        void expect(char ch) {
            if (atEnd() || s.charAt(i) != ch) {
                throw new Malformed("expected '" + ch + "'");
            }
            i++;
        }

        /** RFC 8259 S2: JSON whitespace is exactly space, tab, LF, CR. */
        void skipWs() {
            while (!atEnd()) {
                char ch = s.charAt(i);
                if (ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r') {
                    i++;
                } else {
                    break;
                }
            }
        }

        /** The cursor must be at a JSON string; returns its decoded value, or throws
         *  Malformed if the value is some other JSON type (used for the four required
         *  string-valued members, RFC-0032 S3.3 rule 6). */
        String parseStringValueStrict(String fieldName) {
            if (peekOrEof() != '"') {
                throw new Malformed(fieldName + " is not a string");
            }
            return parseJsonString();
        }

        /** Parses a JSON string literal (cursor at the opening quote) per RFC 8259 S7,
         *  including \\uXXXX escapes, and rejects unescaped control characters. */
        String parseJsonString() {
            expect('"');
            StringBuilder sb = new StringBuilder();
            while (true) {
                if (atEnd()) {
                    throw new Malformed("unterminated string");
                }
                char ch = s.charAt(i++);
                if (ch == '"') {
                    break;
                }
                if (ch == '\\') {
                    if (atEnd()) {
                        throw new Malformed("unterminated escape");
                    }
                    char esc = s.charAt(i++);
                    switch (esc) {
                        case '"' -> sb.append('"');
                        case '\\' -> sb.append('\\');
                        case '/' -> sb.append('/');
                        case 'b' -> sb.append('\b');
                        case 'f' -> sb.append('\f');
                        case 'n' -> sb.append('\n');
                        case 'r' -> sb.append('\r');
                        case 't' -> sb.append('\t');
                        case 'u' -> {
                            if (i + 4 > s.length()) {
                                throw new Malformed("truncated \\u escape");
                            }
                            String hex = s.substring(i, i + 4);
                            int cp;
                            try {
                                cp = Integer.parseInt(hex, 16);
                            } catch (NumberFormatException e) {
                                throw new Malformed("invalid \\u escape");
                            }
                            sb.append((char) cp);
                            i += 4;
                        }
                        default -> throw new Malformed("invalid escape '\\" + esc + "'");
                    }
                } else if (ch < 0x20) {
                    // RFC 8259 S7: unescaped control characters are not allowed in a string.
                    throw new Malformed("unescaped control character in string");
                } else {
                    sb.append(ch);
                }
            }
            return sb.toString();
        }

        /** Validates and consumes one JSON value without interpreting it -- used only for
         *  top-level members RFC-0032 S3.2 requires every verifier to ignore "whatever
         *  its JSON type". Deliberately lenient one level down (no duplicate-key check
         *  inside a skipped object): S3.2 "such a member MUST NOT change the result", so
         *  content inside an ignored member must never turn a well-formed envelope
         *  malformed. */
        void skipValue() {
            skipWs();
            int ch = peekOrEof();
            if (ch == '{') {
                skipObject();
            } else if (ch == '[') {
                skipArray();
            } else if (ch == '"') {
                parseJsonString();
            } else if (ch == 't') {
                literal("true");
            } else if (ch == 'f') {
                literal("false");
            } else if (ch == 'n') {
                literal("null");
            } else if (ch == '-' || (ch >= '0' && ch <= '9')) {
                skipNumber();
            } else {
                throw new Malformed("invalid JSON value");
            }
        }

        private void literal(String word) {
            if (i + word.length() > s.length() || !s.regionMatches(i, word, 0, word.length())) {
                throw new Malformed("invalid literal");
            }
            i += word.length();
        }

        private void skipObject() {
            if (++skipDepth > MAX_SKIP_DEPTH) {
                throw new Malformed("ignored value is nested too deeply");
            }
            try {
                expect('{');
                skipWs();
                if (peekOrEof() == '}') {
                    advance();
                    return;
                }
                while (true) {
                    skipWs();
                    parseJsonString(); // key, discarded -- no duplicate check in a skipped subtree
                    skipWs();
                    expect(':');
                    skipValue();
                    skipWs();
                    char next = next();
                    if (next == ',') {
                        continue;
                    }
                    if (next == '}') {
                        break;
                    }
                    throw new Malformed("expected ',' or '}' in ignored object");
                }
            } finally {
                skipDepth--;
            }
        }

        private void skipArray() {
            if (++skipDepth > MAX_SKIP_DEPTH) {
                throw new Malformed("ignored value is nested too deeply");
            }
            try {
                expect('[');
                skipWs();
                if (peekOrEof() == ']') {
                    advance();
                    return;
                }
                while (true) {
                    skipValue();
                    skipWs();
                    char next = next();
                    if (next == ',') {
                        continue;
                    }
                    if (next == ']') {
                        break;
                    }
                    throw new Malformed("expected ',' or ']' in ignored array");
                }
            } finally {
                skipDepth--;
            }
        }

        private void skipNumber() {
            int start = i;
            if (peekOrEof() == '-') {
                i++;
            }
            if (peekOrEof() == '0') {
                i++;
            } else if (peekOrEof() >= '1' && peekOrEof() <= '9') {
                while (!atEnd() && Character.isDigit(s.charAt(i))) {
                    i++;
                }
            } else {
                throw new Malformed("invalid number");
            }
            if (peekOrEof() == '.') {
                i++;
                if (!(peekOrEof() >= '0' && peekOrEof() <= '9')) {
                    throw new Malformed("invalid number");
                }
                while (!atEnd() && Character.isDigit(s.charAt(i))) {
                    i++;
                }
            }
            if (peekOrEof() == 'e' || peekOrEof() == 'E') {
                i++;
                if (peekOrEof() == '+' || peekOrEof() == '-') {
                    i++;
                }
                if (!(peekOrEof() >= '0' && peekOrEof() <= '9')) {
                    throw new Malformed("invalid number");
                }
                while (!atEnd() && Character.isDigit(s.charAt(i))) {
                    i++;
                }
            }
            if (i == start) {
                throw new Malformed("invalid number");
            }
        }
    }
}
