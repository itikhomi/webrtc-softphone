# Asterisk 22 LTS for the end-to-end tests, built from the official source tarball (checksum verified).
# The configuration is not baked in: docker-compose.yml mounts config/ and entrypoint.sh.

ARG DEBIAN_IMAGE=debian:13-slim

FROM ${DEBIAN_IMAGE} AS build
ARG ASTERISK_VERSION=22.11.0
ARG ASTERISK_SHA256=3bd5ee040509a3d3cd9b1ba9520c18e6ec0a7e7981ca68c457dcd36ba3c54d94

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl bzip2 patch file pkg-config python3 \
      libedit-dev libjansson-dev libsqlite3-dev uuid-dev libxml2-dev libssl-dev libsrtp2-dev \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /usr/src
RUN curl -fsSL -o asterisk.tar.gz \
      "https://downloads.asterisk.org/pub/telephony/asterisk/releases/asterisk-${ASTERISK_VERSION}.tar.gz" \
 && echo "${ASTERISK_SHA256}  asterisk.tar.gz" | sha256sum -c - \
 && tar xzf asterisk.tar.gz \
 && mv "asterisk-${ASTERISK_VERSION}" asterisk

WORKDIR /usr/src/asterisk
# Bundled pjproject (downloaded and verified by the Asterisk build); no sound files or music on hold.
RUN ./configure --with-pjproject-bundled --without-x11 --without-gtk2 > /tmp/configure.log \
 && make menuselect.makeopts \
 && menuselect/menuselect \
      --disable BUILD_NATIVE \
      --disable-category MENUSELECT_CORE_SOUNDS \
      --disable-category MENUSELECT_EXTRA_SOUNDS \
      --disable-category MENUSELECT_MOH \
      menuselect.makeopts \
 && make -j"$(nproc)" > /tmp/make.log \
 && make install DESTDIR=/staging > /tmp/install.log \
 && rm -rf /staging/usr/include /staging/var/run

FROM ${DEBIAN_IMAGE}
ARG ASTERISK_VERSION=22.11.0
LABEL org.opencontainers.image.title="webrtc-softphone-asterisk" \
      org.opencontainers.image.version="${ASTERISK_VERSION}" \
      org.opencontainers.image.description="Asterisk ${ASTERISK_VERSION} for webrtc-softphone end-to-end tests (PJSIP, WebRTC)"

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      libedit2 libjansson4 libsqlite3-0 libuuid1 libxml2 libssl3t64 libsrtp2-1 ca-certificates openssl \
 && rm -rf /var/lib/apt/lists/*

COPY --from=build /staging/ /
RUN ldconfig \
 && groupadd -r -g 1000 asterisk \
 && useradd -r -u 1000 -g asterisk -d /var/lib/asterisk -s /usr/sbin/nologin asterisk \
 && mkdir -p /etc/asterisk/keys /var/run/asterisk /var/log/asterisk /var/spool/asterisk \
 && chown -R asterisk:asterisk /etc/asterisk /var/lib/asterisk /var/spool/asterisk /var/run/asterisk /var/log/asterisk

EXPOSE 8088 8089 20000-20049/udp
