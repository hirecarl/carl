FROM docker.io/cloudflare/sandbox:1.0.3 AS sandbox-tools

FROM node:22-bookworm-slim
# The python3-* data libraries are Debian's builds for run_python (ADR 0030): no pip at run time.
RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates python3 python3-pip ripgrep coreutils util-linux procps \
       python3-numpy python3-pandas python3-matplotlib python3-openpyxl python3-reportlab poppler-utils fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable \
    && useradd --create-home carl \
    && mkdir /workspace \
    && install -d -o carl -g carl /workspace/analysis \
    && git config --system --add safe.directory /workspace/repo
COPY --from=sandbox-tools /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
COPY analysis.py checkout.py run-session.py /usr/local/lib/carl/
# Isolated Python (-I) still imports modules from Debian's system package directory.
COPY carl_report.py carl_read_file.py /usr/lib/python3/dist-packages/
CMD ["sleep", "infinity"]
