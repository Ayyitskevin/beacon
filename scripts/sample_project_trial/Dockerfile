FROM ubuntu:24.04@sha256:33ceb71981b602c1a7443a53469e4dba065f7503eab3078a2d7a57a2ab987517

# The base ships Ubuntu's archive signing keys but no TLS trust bundle.
ADD https://curl.se/ca/cacert-2026-03-19.pem /tmp/bootstrap-ca.pem
RUN echo 'b6e66569cc3d438dd5abe514d0df50005d570bfc96c14dca8f768d020cb96171  /tmp/bootstrap-ca.pem' | sha256sum -c - \
    && chmod 0644 /tmp/bootstrap-ca.pem \
    && rm /etc/apt/sources.list.d/ubuntu.sources \
    && echo 'deb [check-valid-until=no signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://snapshot.ubuntu.com/ubuntu/20260912T000000Z/ noble main universe' > /etc/apt/sources.list \
    && echo 'deb [check-valid-until=no signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://snapshot.ubuntu.com/ubuntu/20260912T000000Z/ noble-updates main universe' >> /etc/apt/sources.list \
    && apt-get -o Acquire::https::CaInfo=/tmp/bootstrap-ca.pem -o APT::Update::Error-Mode=any update \
    && DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::https::CaInfo=/tmp/bootstrap-ca.pem install -y --no-install-recommends \
        ca-certificates git imagemagick libegl1 libfribidi0 libgles2 libharfbuzz0b \
        procps python3 tesseract-ocr x11-utils xauth xdotool xvfb \
    && git --version \
    && rm -rf /var/lib/apt/lists/* /tmp/bootstrap-ca.pem
