# Run only on a cache miss, inside a private staging directory.
set -eu
export LC_ALL=C
cache=$1
shift
mkdir -p "$cache" include lib notices
root=$PWD

verify_archive() {
    printf '%s  %s\n' "$1" "$2" | shasum -a 256 -c - >/dev/null
}

fetch_source() {
    url=$1
    digest=$2
    archive="$cache/$digest"
    if ! test -f "$archive" || ! verify_archive "$digest" "$archive"; then
        curl --proto '=https' --proto-redir '=https' --fail --location --silent --show-error \
            --retry 3 --max-time 180 "$url" -o download
        if ! verify_archive "$digest" download; then
            echo "Checksum mismatch for $url (expected $digest)" >&2
            exit 1
        fi
        mv download "$archive"
    fi
    printf '%s  %s\n' "$digest" "$url" >> sources.txt
}

extract_archive() {
    fetch_source "$@"
    case "$url" in
        *.zip) unzip -q "$archive" ;;
        *.tar.xz) tar xJf "$archive" ;;
        *) tar xzf "$archive" ;;
    esac
}

compile_archive() {
    name=$1
    shift
    cc -O2 -fPIC -I"$root/include" -c "$@"
    ar rcs "$root/lib/lib$name.a" ./*.o
}

# Only filenames and hashes from the host's trusted inventory reach this path.
if test "$1" = sources; then
    base=$2
    shift 2
    while test "$#" -gt 0; do
        fetch_source "$base$1" "$2"
        case "$1" in
            *.h) cp "$archive" "include/$1" ;;
            *.c) cp "$archive" "$1" ;;
            *) cp "$archive" "notices/$1" ;;
        esac
        shift 2
    done
    compile_archive dependency ./*.c
    exit 0
fi

if test "$1" = single; then
    fetch_source "$2" "$3"
    cp "$archive" "include/$4"
    cp "$archive" "notices/$4"
    shift 4
    cc -std=gnu11 -O2 -fPIC -x c "$@" -c "$archive" -o dependency.o
    ar rcs lib/libdependency.a dependency.o
    exit 0
fi

if test "$1" = header; then
    fetch_source "$2" "$3"
    cp "$archive" include/dependency.h
    fetch_source "$4" "$5"
    cp "$archive" notices/LICENSE
    exit 0
fi

for package in "$@"; do
    case "$package" in
        sqlite)
            extract_archive https://www.sqlite.org/2025/sqlite-amalgamation-3500400.zip \
                1d3049dd0f830a025a53105fc79fd2ab9431aea99e137809d064d8ee8356b032
            cp sqlite-amalgamation-*/sqlite3.h include/
            head -n 11 include/sqlite3.h > notices/SQLite.txt
            (cd sqlite-amalgamation-* && compile_archive sqlite3 -DSQLITE_OMIT_LOAD_EXTENSION sqlite3.c)
            ;;
        png)
            extract_archive https://github.com/madler/zlib/releases/download/v1.3.2/zlib-1.3.2.tar.gz \
                bb329a0a2cd0274d05519d61c667c062e06990d72e125ee2dfa8de64f0119d16
            cp zlib-*/zlib.h zlib-*/zconf.h include/
            cp zlib-*/LICENSE notices/zlib.txt
            (cd zlib-* && compile_archive z adler32.c compress.c crc32.c deflate.c \
                inffast.c inflate.c inftrees.c trees.c uncompr.c zutil.c)
            # Keep verified offline builds working. New installs use the
            # published release instead of a generated Git tag tarball.
            tag=a9d4df463d36a6e5f9c29bd6f4967312d17e996c1854f3511f833924eb1993cf
            if test -f "$cache/$tag" && verify_archive "$tag" "$cache/$tag"; then
                extract_archive https://github.com/pnggroup/libpng/archive/refs/tags/v1.6.58.tar.gz "$tag"
            else
                extract_archive https://downloads.sourceforge.net/project/libpng/libpng16/1.6.58/libpng-1.6.58.tar.xz \
                    28eb403f51f0f7405249132cecfe82ea5c0ef97f1b32c5a65828814ae0d34775
            fi
            cp libpng-*/png.h libpng-*/pngconf.h include/
            cp libpng-*/scripts/pnglibconf.h.prebuilt include/pnglibconf.h
            cp libpng-*/LICENSE notices/libpng.txt
            (cd libpng-* && compile_archive png16 -DPNG_ARM_NEON_OPT=0 -DPNG_INTEL_SSE_OPT=0 png*.c)
            ;;
        sdl)
            extract_archive https://github.com/libsdl-org/SDL/releases/download/release-2.32.8/SDL2-2.32.8.tar.gz \
                0ca83e9c9b31e18288c7ec811108e58bac1f1bb5ec6577ad386830eac51c787e
            cp SDL2-*/LICENSE.txt notices/SDL2.txt
            (cd SDL2-* && ./configure --disable-shared --enable-static --disable-audio \
                --disable-joystick --disable-haptic --disable-sensor --disable-hidapi \
                --disable-video-vulkan --disable-video-kmsdrm --disable-video-wayland \
                --disable-libudev --disable-dbus --disable-ibus --disable-fcitx \
                --disable-video-opengl --disable-video-opengles > configure.log && \
                make -j4 build/libSDL2.la > build.log && \
                cp build/.libs/libSDL2.a "$root/lib/" && cp include/*.h "$root/include/" && \
                sh sdl2-config --static-libs > "$root/link.txt")
            ;;
        *) exit 2 ;;
    esac
done
