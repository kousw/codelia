const within = (root: string, name: string): boolean =>
	root === "/" || root === name || name.startsWith(`${root}/`);
// Both Linux sandbox backends isolate `/proc`, `/dev`, `/sys`, and `/run`
// (unmounted in Linux MXC Bubblewrap, masked in Linux gVisor), so host runtime
// mounts such as `/run/snapd/ns` and `nsfs` namespace binds are unreachable.
const replacedSystemTrees = ["/proc", "/dev", "/sys", "/run"];
const nsfsRootPattern = /^[a-z]+:\[\d+\]$/;

function parseMountInfo(text: string) {
	return text
		.trimEnd()
		.split("\n")
		.map((line) => {
			const fields = line.split(" ");
			const separator = fields.indexOf("-");
			const [, , device, root, target] = fields;
			const type = fields[separator + 1];
			const validRoot =
				root?.startsWith("/") ||
				(type === "nsfs" && Boolean(root && nsfsRootPattern.test(root)));
			if (
				separator < 6 ||
				!type ||
				!/^\d+:\d+$/.test(device) ||
				!validRoot ||
				!target?.startsWith("/")
			)
				throw new Error("unknown_mount_topology");
			return { device, root, target, type };
		});
}

// Refuse overlapping views of a filesystem; a pathname mask cannot hide a
// separate bind alias.
function checkMountViews(mounts: ReturnType<typeof parseMountInfo>): void {
	const views = new Map<string, string[]>();
	for (const { device, root, type } of mounts) {
		if (
			[
				"proc",
				"sysfs",
				"cgroup",
				"cgroup2",
				"devtmpfs",
				"devpts",
				"mqueue",
				"debugfs",
				"securityfs",
				"tracefs",
				"bpf",
				"configfs",
				"autofs",
				"nsfs",
			].includes(type)
		)
			throw new Error("unmediated_system_mount");
		const roots = views.get(device) ?? [];
		if (roots.some((other) => within(other, root) || within(root, other)))
			throw new Error("aliased_host_mount");
		roots.push(root);
		views.set(device, roots);
	}
}

export function checkLinuxMountTopology(text: string): void {
	checkMountViews(
		parseMountInfo(text).filter(
			({ target }) => !replacedSystemTrees.some((root) => within(root, target)),
		),
	);
}
