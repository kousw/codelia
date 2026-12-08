import { readFile } from "node:fs/promises";
import path from "node:path";

export type JsonSchemaObject = Record<string, unknown>;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export const loadJsonSchemaOption = async (
	raw: string,
	cwd = process.cwd(),
): Promise<JsonSchemaObject> => {
	const trimmed = raw.trim();
	if (!trimmed) {
		throw new Error("--json-schema requires a JSON object or @<file> path");
	}
	let source = trimmed;
	if (trimmed.startsWith("@")) {
		const filePath = trimmed.slice(1).trim();
		if (!filePath) {
			throw new Error("--json-schema @<file> requires a file path");
		}
		const resolved = path.resolve(cwd, filePath);
		try {
			source = await readFile(resolved, "utf8");
		} catch (error) {
			throw new Error(
				`Failed to read --json-schema file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(source);
	} catch (error) {
		throw new Error(
			`Invalid JSON in --json-schema: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!isPlainObject(parsed)) {
		throw new Error("--json-schema must be a JSON object");
	}
	return parsed;
};

export const extractJsonFromModelOutput = (
	rawText: string,
):
	| { ok: true; value: unknown; canonical: string }
	| { ok: false; error: string } => {
	const trimmed = rawText.trim();
	if (!trimmed) {
		return { ok: false, error: "Response was empty; expected JSON" };
	}
	try {
		const value = JSON.parse(trimmed);
		return { ok: true, value, canonical: JSON.stringify(value) };
	} catch {
		// Fall back to a single fenced JSON code block if the model wrapped its answer.
	}
	const fencedMatches = [
		...trimmed.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gi),
	];
	if (fencedMatches.length === 1) {
		const candidate = fencedMatches[0][1].trim();
		try {
			const value = JSON.parse(candidate);
			return { ok: true, value, canonical: JSON.stringify(value) };
		} catch (error) {
			return {
				ok: false,
				error: `Fenced JSON block could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}
	return {
		ok: false,
		error: "Response was not valid JSON",
	};
};

const deepEqual = (a: unknown, b: unknown): boolean => {
	if (Object.is(a, b)) return true;
	if (typeof a !== typeof b || a === null || b === null) return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
			return false;
		return a.every((entry, idx) => deepEqual(entry, b[idx]));
	}
	if (isPlainObject(a) && isPlainObject(b)) {
		const aKeys = Object.keys(a);
		const bKeys = Object.keys(b);
		if (aKeys.length !== bKeys.length) return false;
		return aKeys.every(
			(key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]),
		);
	}
	return false;
};

const matchesType = (value: unknown, expectedType: string): boolean => {
	switch (expectedType) {
		case "null":
			return value === null;
		case "boolean":
			return typeof value === "boolean";
		case "number":
			return typeof value === "number" && Number.isFinite(value);
		case "integer":
			return typeof value === "number" && Number.isInteger(value);
		case "string":
			return typeof value === "string";
		case "array":
			return Array.isArray(value);
		case "object":
			return isPlainObject(value);
		default:
			return true;
	}
};

const resolveLocalRef = (
	root: JsonSchemaObject,
	ref: string,
): JsonSchemaObject | null => {
	if (!ref.startsWith("#/")) return null;
	const parts = ref
		.slice(2)
		.split("/")
		.map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
	let current: unknown = root;
	for (const part of parts) {
		if (!isPlainObject(current) || !Object.hasOwn(current, part)) {
			return null;
		}
		current = current[part];
	}
	return isPlainObject(current) ? current : null;
};

const validateInternal = (
	value: unknown,
	schema: JsonSchemaObject,
	root: JsonSchemaObject,
	pathLabel: string,
	depth: number,
): string[] => {
	if (depth > 32) {
		return [`${pathLabel}: schema validation exceeded maximum depth`];
	}
	if (typeof schema.$ref === "string") {
		const target = resolveLocalRef(root, schema.$ref);
		if (!target) {
			return [`${pathLabel}: unresolvable $ref ${schema.$ref}`];
		}
		return validateInternal(value, target, root, pathLabel, depth + 1);
	}

	const errors: string[] = [];

	if (schema.nullable === true && value === null) {
		return [];
	}

	if (schema.const !== undefined && !deepEqual(value, schema.const)) {
		errors.push(`${pathLabel}: must equal ${JSON.stringify(schema.const)}`);
	}

	if (Array.isArray(schema.enum)) {
		if (!schema.enum.some((candidate) => deepEqual(value, candidate))) {
			errors.push(
				`${pathLabel}: must be one of ${JSON.stringify(schema.enum)}`,
			);
		}
	}

	if (schema.type !== undefined) {
		const allowed = Array.isArray(schema.type)
			? schema.type.filter((item): item is string => typeof item === "string")
			: typeof schema.type === "string"
				? [schema.type]
				: [];
		if (
			allowed.length > 0 &&
			!allowed.some((expected) => matchesType(value, expected))
		) {
			errors.push(`${pathLabel}: expected type ${allowed.join("|")}`);
			return errors;
		}
	}

	if (Array.isArray(schema.allOf)) {
		for (const sub of schema.allOf) {
			if (isPlainObject(sub)) {
				errors.push(
					...validateInternal(value, sub, root, pathLabel, depth + 1),
				);
			}
		}
	}

	if (Array.isArray(schema.anyOf)) {
		const subSchemas = schema.anyOf.filter(isPlainObject);
		if (
			subSchemas.length > 0 &&
			!subSchemas.some(
				(sub) =>
					validateInternal(value, sub, root, pathLabel, depth + 1).length === 0,
			)
		) {
			errors.push(`${pathLabel}: did not match anyOf schema`);
		}
	}

	if (Array.isArray(schema.oneOf)) {
		const subSchemas = schema.oneOf.filter(isPlainObject);
		if (subSchemas.length > 0) {
			const matches = subSchemas.filter(
				(sub) =>
					validateInternal(value, sub, root, pathLabel, depth + 1).length === 0,
			).length;
			if (matches !== 1) {
				errors.push(
					`${pathLabel}: expected exactly 1 oneOf match, got ${matches}`,
				);
			}
		}
	}

	if (typeof value === "string") {
		if (
			typeof schema.minLength === "number" &&
			value.length < schema.minLength
		) {
			errors.push(
				`${pathLabel}: length ${value.length} is less than minLength ${schema.minLength}`,
			);
		}
		if (
			typeof schema.maxLength === "number" &&
			value.length > schema.maxLength
		) {
			errors.push(
				`${pathLabel}: length ${value.length} exceeds maxLength ${schema.maxLength}`,
			);
		}
		if (typeof schema.pattern === "string") {
			try {
				if (!new RegExp(schema.pattern).test(value)) {
					errors.push(`${pathLabel}: does not match pattern ${schema.pattern}`);
				}
			} catch {
				// Ignore unsupported regex syntax in user schema.
			}
		}
	}

	if (typeof value === "number" && Number.isFinite(value)) {
		if (typeof schema.minimum === "number" && value < schema.minimum) {
			errors.push(
				`${pathLabel}: ${value} is less than minimum ${schema.minimum}`,
			);
		}
		if (typeof schema.maximum === "number" && value > schema.maximum) {
			errors.push(`${pathLabel}: ${value} exceeds maximum ${schema.maximum}`);
		}
		if (
			typeof schema.exclusiveMinimum === "number" &&
			value <= schema.exclusiveMinimum
		) {
			errors.push(
				`${pathLabel}: ${value} must be > ${schema.exclusiveMinimum}`,
			);
		}
		if (
			typeof schema.exclusiveMaximum === "number" &&
			value >= schema.exclusiveMaximum
		) {
			errors.push(
				`${pathLabel}: ${value} must be < ${schema.exclusiveMaximum}`,
			);
		}
	}

	if (Array.isArray(value)) {
		if (typeof schema.minItems === "number" && value.length < schema.minItems) {
			errors.push(
				`${pathLabel}: array length ${value.length} is less than minItems ${schema.minItems}`,
			);
		}
		if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
			errors.push(
				`${pathLabel}: array length ${value.length} exceeds maxItems ${schema.maxItems}`,
			);
		}
		if (isPlainObject(schema.items)) {
			for (let i = 0; i < value.length; i += 1) {
				errors.push(
					...validateInternal(
						value[i],
						schema.items,
						root,
						`${pathLabel}[${i}]`,
						depth + 1,
					),
				);
			}
		}
	}

	if (isPlainObject(value)) {
		if (Array.isArray(schema.required)) {
			for (const req of schema.required) {
				if (typeof req === "string" && !Object.hasOwn(value, req)) {
					errors.push(`${pathLabel}: missing required property "${req}"`);
				}
			}
		}
		const props = isPlainObject(schema.properties) ? schema.properties : null;
		for (const [key, propValue] of Object.entries(value)) {
			if (props && Object.hasOwn(props, key)) {
				const propSchema = props[key];
				if (isPlainObject(propSchema)) {
					errors.push(
						...validateInternal(
							propValue,
							propSchema,
							root,
							`${pathLabel}.${key}`,
							depth + 1,
						),
					);
				}
			} else if (schema.additionalProperties === false) {
				errors.push(`${pathLabel}: unexpected property "${key}"`);
			} else if (isPlainObject(schema.additionalProperties)) {
				errors.push(
					...validateInternal(
						propValue,
						schema.additionalProperties,
						root,
						`${pathLabel}.${key}`,
						depth + 1,
					),
				);
			}
		}
	}

	return errors;
};

export const validateAgainstJsonSchema = (
	value: unknown,
	schema: JsonSchemaObject,
): string[] => validateInternal(value, schema, schema, "$", 0);

export const buildJsonSchemaInstruction = (schema: JsonSchemaObject): string =>
	[
		"Output Requirement:",
		"Respond with ONLY a single valid JSON value matching this JSON Schema (no markdown code fences, no commentary):",
		JSON.stringify(schema),
	].join("\n");

export const buildJsonSchemaRepairPrompt = (
	schema: JsonSchemaObject,
	errors: readonly string[],
): string =>
	[
		"Your previous response did not match the required JSON Schema.",
		"Validation errors:",
		...errors.slice(0, 10).map((err) => `- ${err}`),
		"",
		"Return ONLY a single valid JSON value matching this schema (no markdown fences or explanation):",
		JSON.stringify(schema),
	].join("\n");
