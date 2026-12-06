#!/bin/sh
set -eu
umask 022

die() {
    printf 'codelia installer: %s\n' "$*" >&2
    exit 1
}

usage() {
    cat <<'EOF'
Usage: install.sh [options]
  --version X.Y.Z|vX.Y.Z|latest  Release version (default: latest)
  --install-dir DIR              Install root (default: $XDG_DATA_HOME/codelia
                                 or $HOME/.local/share/codelia)
  --bin-dir DIR                  Command directory (default: $HOME/.local/bin)
  --base-url URL|DIR             GitHub Releases URL or directory of assets
  --target TARGET                Override OS and CPU detection
  --force                        Replace an existing non-standalone command
  --modify-path                  Add the command directory to your shell profile
  --no-modify-path               Skip shell profile updates and prompts
  --help                         Show this help

Environment: CODELIA_INSTALL_VERSION, CODELIA_INSTALL_DIR, CODELIA_BIN_DIR,
             CODELIA_RELEASE_BASE_URL. Command-line options take precedence.
EOF
}

version=${CODELIA_INSTALL_VERSION:-latest}
install_dir=${CODELIA_INSTALL_DIR:-}
bin_dir=${CODELIA_BIN_DIR:-}
base_url=${CODELIA_RELEASE_BASE_URL:-https://github.com/kousw/codelia/releases}
target=
force=false
modify_path=prompt
while [ "$#" -gt 0 ]; do
    case "$1" in
        --help) usage; exit 0 ;;
        --force) force=true; shift ;;
        --modify-path) modify_path=yes; shift ;;
        --no-modify-path) modify_path=no; shift ;;
        --version|--install-dir|--bin-dir|--base-url|--target)
            [ "$#" -ge 2 ] && [ -n "$2" ] || die "$1 requires a value"
            case "$2" in --*) die "$1 requires a value" ;; esac
            case "$1" in
                --version) version=$2 ;;
                --install-dir) install_dir=$2 ;;
                --bin-dir) bin_dir=$2 ;;
                --base-url) base_url=$2 ;;
                --target) target=$2 ;;
            esac
            shift 2 ;;
        *) die "unknown option $1 (see --help)" ;;
    esac
done

install_dir=${install_dir:-${XDG_DATA_HOME:-${HOME:?HOME is required}/.local/share}/codelia}
bin_dir=${bin_dir:-${HOME:?HOME is required}/.local/bin}

is_version() {
    case "$1" in ''|*[!0-9.]*) return 1 ;; esac
    printf '%s\n' "$1" | LC_ALL=C grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'
}

if [ "$version" != latest ]; then
    version=${version#v}
    is_version "$version" || die 'expected a version in X.Y.Z, vX.Y.Z, or latest format'
fi

host_os=$(uname -s)
case "$host_os" in
    Darwin) host_platform=darwin ;;
    Linux) host_platform=linux ;;
    *) die "unsupported OS $host_os" ;;
esac

if [ -z "$target" ]; then
    host_arch=$(uname -m)
    if [ "$host_os/$host_arch" = Darwin/x86_64 ] &&
        [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || :)" = 1 ]; then
        host_arch=arm64
    fi
    case "$host_os/$host_arch" in
        Darwin/arm64) target=darwin-arm64 ;;
        Linux/x86_64|Linux/amd64)
            if LC_ALL=C grep -Eq '(^|[[:space:]])avx2([[:space:]]|$)' /proc/cpuinfo 2>/dev/null; then
                target=linux-x64
            else
                target=linux-x64-baseline
            fi ;;
        Linux/aarch64|Linux/arm64) target=linux-arm64 ;;
        Darwin/x86_64) target=darwin-x64 ;;
        *) die "no standalone release for $host_os/$host_arch. See the npm installation instructions." ;;
    esac
fi
case "$target" in
    darwin-arm64|linux-x64|linux-x64-baseline) ;;
    *) die "no standalone release for target $target. Published targets: darwin-arm64, linux-x64, linux-x64-baseline." ;;
esac
[ "${target%%-*}" = "$host_platform" ] ||
    die "target $target does not match host OS $host_os"

if [ "$host_os" = Linux ]; then
    if ! libc_version=$(LC_ALL=C getconf GNU_LIBC_VERSION 2>/dev/null) ||
        ! printf '%s\n' "$libc_version" | LC_ALL=C grep -Eq '^glibc [0-9]+\.[0-9]+(\.[0-9]+)?$'; then
        ldd_status=0
        ldd_version=$(LC_ALL=C ldd --version 2>&1) || ldd_status=$?
        if printf '%s\n' "$ldd_version" | LC_ALL=C grep -iq musl; then
            die 'Linux standalone builds require glibc. This host uses musl.'
        fi
        [ "$ldd_status" -eq 0 ] &&
            printf '%s\n' "$ldd_version" | head -n 1 |
                LC_ALL=C grep -Eiq '^ldd[[:space:]]+\([^)]*(GNU libc|glibc)([[:space:])])' ||
            die 'Linux standalone builds require glibc. Could not confirm the host libc.'
        libc_version=$(printf '%s\n' "$ldd_version" | LC_ALL=C awk 'NR == 1 { print $NF }')
    else
        libc_version=${libc_version#glibc }
    fi
    printf '%s\n' "$libc_version" | LC_ALL=C grep -Eq '^[0-9]+\.[0-9]+(\.[0-9]+)?$' ||
        die 'Linux standalone builds require glibc 2.35 or later. Could not determine the host glibc version.'
    printf '%s\n' "$libc_version" |
        LC_ALL=C awk -F . '{ exit !($1 + 0 > 2 || ($1 + 0 == 2 && $2 + 0 >= 35)) }' ||
        die "Linux standalone builds require glibc 2.35 or later. Found glibc $libc_version."
fi

download() {
    case "$1" in
        file://*)
            local_file=${1#file://}
            if [ -f "$local_file" ]; then
                cp "$local_file" "$2"
                return
            fi
            curl -q --proto '=file' -fsS -o "$2" -- "$1" ;;
        https://*) curl -q --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL -o "$2" -- "$1" ;;
        *) cp "$1" "$2" ;;
    esac
}

sha256() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum < "$1"
    elif command -v shasum >/dev/null 2>&1; then
        shasum -a 256 < "$1"
    else
        die 'sha256sum or shasum is required'
    fi
}

case "$install_dir" in /*) ;; *) install_dir=$PWD/$install_dir ;; esac
case "$bin_dir" in /*) ;; *) bin_dir=$PWD/$bin_dir ;; esac
versions=$install_dir/versions
releases=$versions/.releases
command_path=$bin_dir/codelia

check_release_directories() {
    for dir in "$versions" "$releases"; do
        if [ -L "$dir" ] || { [ -e "$dir" ] && [ ! -d "$dir" ]; }; then
            die "$dir must be a real directory"
        fi
    done
}

physical_directory() (
    CDPATH= cd -P "$1" && pwd -P
)

is_standalone_link() (
    [ -L "$command_path" ] || return 1
    resolved_versions=$(physical_directory "$versions") || return 1
    candidate=$command_path
    hops=0
    while [ -L "$candidate" ]; do
        [ "$hops" -lt 40 ] || return 1
        hops=$((hops + 1))
        destination=$(readlink "$candidate") || return 1
        case "$destination" in
            /*) candidate=$destination ;;
            *) candidate=${candidate%/*}/$destination ;;
        esac
    done
    case "${candidate##*/}" in
        ''|.|..) return 1 ;;
    esac
    parent=$(physical_directory "${candidate%/*}/") || return 1
    case "${parent%/}/${candidate##*/}" in
        "$resolved_versions"/*) return 0 ;;
        *) return 1 ;;
    esac
)

check_command_path() {
    if [ -d "$command_path" ] && [ ! -L "$command_path" ]; then
        die "$command_path is a directory"
    fi
    if [ "$force" = false ] && { [ -e "$command_path" ] || [ -L "$command_path" ]; } &&
        ! is_standalone_link 2>/dev/null; then
        die "$command_path already exists outside this standalone installation. Use --force to replace it."
    fi
}

if [ "$base_url" != / ]; then base_url=${base_url%/}; fi
case "$base_url" in
    https://*|file://*|/*) ;;
    *://*) die 'remote assets require an https:// URL' ;;
    *) base_url=$PWD/$base_url ;;
esac
check_release_directories
check_command_path

download_dir=
staged_release=
version_link_dir=
bin_link_dir=
cleanup() {
    for temporary in "$download_dir" "$staged_release" "$version_link_dir" "$bin_link_dir"; do
        if [ -n "$temporary" ]; then rm -rf "$temporary"; fi
    done
}

trap cleanup 0
trap 'exit 1' HUP INT TERM
download_dir=$(mktemp -d "${TMPDIR:-/tmp}/codelia-install.XXXXXXXX")
chmod 700 "$download_dir"

asset_url=$base_url
github_releases=false
case "$base_url" in
    https://*/releases)
        github_releases=true
        if [ "$version" = latest ]; then
            asset_url=$base_url/latest/download
        else
            asset_url=$base_url/download/v$version
        fi ;;
esac

sums=$download_dir/SHA256SUMS
download "$asset_url/SHA256SUMS" "$sums" || die 'could not download SHA256SUMS'
if [ "$version" = latest ]; then
    # An asset directory can contain checksums for several releases.
    version=$(LC_ALL=C awk -v target="$target" '
        $2 ~ ("^codelia-v[0-9]+\\.[0-9]+\\.[0-9]+-" target "\\.tar\\.gz$") {
            sub(/^codelia-v/, "", $2)
            sub(/-.*/, "", $2)
            print $2
        }
    ' "$sums" | LC_ALL=C sort -t . -k 1,1n -k 2,2n -k 3,3n | tail -n 1)
    is_version "$version" || die "SHA256SUMS has no release for $target"
    # Pin the asset URL to the version just obtained from the latest release.
    if [ "$github_releases" = true ]; then asset_url=$base_url/download/v$version; fi
fi

archive_name=codelia-v$version-$target.tar.gz
expected=$(LC_ALL=C awk -v name="$archive_name" '
    $2 == name { count++; if (NF == 2) digest = tolower($1) }
    END { if (count == 1) print digest }
' "$sums")
case "$expected" in
    ''|*[!0123456789abcdef]*) die "missing or invalid checksum for $archive_name" ;;
esac
[ "${#expected}" -eq 64 ] || die "invalid checksum for $archive_name"
archive=$download_dir/$archive_name
download "$asset_url/$archive_name" "$archive" || die "could not download $archive_name"
actual=$(sha256 "$archive") || die "could not hash $archive_name"
[ "${actual%% *}" = "$expected" ] || die "SHA-256 mismatch for $archive_name"

unpack=$download_dir/unpack
mkdir "$unpack"
COPYFILE_DISABLE=1 tar -xzf "$archive" --no-same-owner --no-same-permissions \
    -C "$unpack" -- "versions/$version" || die "could not extract $archive_name"
payload=$unpack/versions/$version
for dir in "$unpack/versions" "$payload" "$payload/bin" "$payload/libexec"; do
    [ -d "$dir" ] && [ ! -L "$dir" ] || die "invalid directory in $archive_name: ${dir#"$unpack/"}"
done
require_file() {
    [ -f "$payload/$1" ] && [ ! -L "$payload/$1" ] || die "missing regular file in $archive_name: $1"
}
require_file bin/codelia
require_file libexec/codelia-tui
require_file libexec/codelia-helper
require_file libexec/codelia-mxc-launcher
require_file libexec/MXC-LICENSE.md

version_path=$versions/$version
if [ -e "$version_path" ] && [ ! -L "$version_path" ]; then
    die "$version_path already exists outside this installer's layout"
fi

replace_link() {
    # Treat a destination symlink to a directory as a link on both platforms.
    case "$host_os" in
        Darwin) /bin/mv -fh "$1" "$2" ;;
        Linux) mv -fT "$1" "$2" ;;
    esac
}

# Retain immutable version trees so running processes keep their matching
# libexec files even when another copy of the same version is installed.
check_release_directories
mkdir -p "$releases" "$bin_dir"
check_release_directories
staged_release=$(mktemp -d "$releases/$version.XXXXXXXX")
mkdir "$staged_release/bin" "$staged_release/libexec"
install -m 0755 "$payload/bin/codelia" "$staged_release/bin/codelia"
for binary in codelia-tui codelia-helper codelia-mxc-launcher; do
    install -m 0755 "$payload/libexec/$binary" "$staged_release/libexec/$binary"
done
install -m 0644 "$payload/libexec/MXC-LICENSE.md" "$staged_release/libexec/MXC-LICENSE.md"
chmod 755 "$staged_release"

installed_version=$("$staged_release/bin/codelia" --version) ||
    die "staged codelia --version failed for v$version"
case "$installed_version" in
    "$version") ;;
    "$version (dev "*)
        [ "$github_releases" = false ] ||
            die "staged codelia --version returned '$installed_version', expected '$version'" ;;
    *)
        die "staged codelia --version returned '$installed_version', expected '$version'" ;;
esac

version_link_dir=$(mktemp -d "$versions/.link.XXXXXXXX")
bin_link_dir=$(mktemp -d "$bin_dir/.codelia.XXXXXXXX")
ln -s ".releases/${staged_release##*/}" "$version_link_dir/$version"
ln -s "$version_path/bin/codelia" "$bin_link_dir/codelia"
check_command_path

# Once publication begins, cleanup must leave the tree available to readers
# even if a signal arrives between the two link replacements.
staged_release=
replace_link "$version_link_dir/$version" "$version_path"
replace_link "$bin_link_dir/codelia" "$command_path"

printf 'Installed Codelia v%s (%s) at %s\n' "$version" "$target" "$command_path"

shell_quote() {
    printf '%s' "$1" | sed "s/'/'\\\\''/g"
}

configure_path() {
    case ":${PATH:-}:" in
        *":$bin_dir:"*) return 0 ;;
    esac

    case "$bin_dir" in
        *'
'*)
            printf 'Add %s to PATH to run codelia by name.\n' "$bin_dir"
            return 0 ;;
    esac

    if [ -z "${HOME:-}" ]; then
        printf 'Add %s to PATH to run codelia by name.\n' "$bin_dir"
        return 0
    fi

    shell_path=${SHELL:-}
    shell_name=${shell_path##*/}
    profile_kind=posix
    case "$shell_name" in
        zsh)
            profile_file=${ZDOTDIR:-$HOME}/.zshrc ;;
        bash)
            if [ "$host_os" = Darwin ] && { [ -f "$HOME/.bash_profile" ] || [ ! -f "$HOME/.bashrc" ]; }; then
                profile_file=$HOME/.bash_profile
            else
                profile_file=$HOME/.bashrc
            fi ;;
        fish)
            profile_kind=fish
            profile_file=${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish ;;
        *)
            profile_file=$HOME/.profile ;;
    esac

    if [ "$bin_dir" = "$HOME/.local/bin" ]; then
        if [ "$profile_kind" = fish ]; then
            path_line='fish_add_path "$HOME/.local/bin"'
        else
            path_line='export PATH="$HOME/.local/bin:$PATH"'
        fi
    else
        quoted_bin_dir=$(shell_quote "$bin_dir")
        if [ "$profile_kind" = fish ]; then
            path_line="fish_add_path '$quoted_bin_dir'"
        else
            path_line="export PATH='$quoted_bin_dir':\"\$PATH\""
        fi
    fi

    if [ -f "$profile_file" ] && grep -Fqx "$path_line" "$profile_file" 2>/dev/null; then
        printf 'PATH entry already exists in %s.\n' "$profile_file"
        printf 'Restart your shell or run: source %s\n' "$profile_file"
        return 0
    fi

    profile_writable=true
    if [ -d "$profile_file" ] || { [ -L "$profile_file" ] && [ ! -e "$profile_file" ]; } || { [ -e "$profile_file" ] && [ ! -w "$profile_file" ]; }; then
        profile_writable=false
    fi

    should_add=false
    case "$modify_path" in
        yes)
            should_add=$profile_writable ;;
        no)
            should_add=false ;;
        prompt)
            if [ "$profile_writable" = true ] && [ -t 0 ] && [ -t 1 ]; then
                printf 'Add %s to PATH in %s? [y/N] ' "$bin_dir" "$profile_file"
                answer=
                if IFS= read -r answer; then
                    case "$answer" in
                        y|Y|yes|YES|Yes) should_add=true ;;
                    esac
                fi
            fi ;;
    esac

    if [ "$should_add" = true ]; then
        if mkdir -p "$(dirname "$profile_file")" 2>/dev/null; then
            if [ -s "$profile_file" ]; then
                if [ "$(tail -c 1 "$profile_file" | wc -l)" -eq 0 ]; then
                    printf '\n' >> "$profile_file"
                fi
                printf '\n' >> "$profile_file"
            fi
            if printf '# Added by codelia installer\n%s\n' "$path_line" >> "$profile_file" 2>/dev/null; then
                printf 'Added %s to PATH in %s.\n' "$bin_dir" "$profile_file"
                printf 'Restart your shell or run: source %s\n' "$profile_file"
                return 0
            fi
        fi
    fi

    if [ "$profile_writable" = false ]; then
        printf 'Add %s to PATH in your shell configuration (%s is read-only):\n' "$bin_dir" "$profile_file"
        printf '  %s\n' "$path_line"
        return 0
    fi

    printf 'Add %s to PATH to run codelia by name:\n' "$bin_dir"
    if [ "$profile_kind" = fish ]; then
        printf '  %s\n' "$path_line"
    else
        quoted_line=$(shell_quote "$path_line")
        case "$profile_file" in
            "$HOME"/*)
                rel_profile=${profile_file#"$HOME"/}
                case "$rel_profile" in
                    *[!A-Za-z0-9._/-]*)
                        quoted_profile="'$(shell_quote "$profile_file")'" ;;
                    *)
                        quoted_profile="~/$rel_profile" ;;
                esac ;;
            *)
                quoted_profile="'$(shell_quote "$profile_file")'" ;;
        esac
        printf "  echo '%s' >> %s && source %s\n" "$quoted_line" "$quoted_profile" "$quoted_profile"
    fi
}

configure_path
