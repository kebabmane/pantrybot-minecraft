FROM python@sha256:e32be0e55814a08977501ca863271d9bd02443710db8f2afaf8372e2c4508530 AS runtime
USER root
RUN apt-get update && apt-get install -y --no-install-recommends libopus0 ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt /app/
RUN pip install --no-cache-dir -r requirements.txt
COPY bridge.py /app/
RUN mkdir /voice-status && chown 996:988 /voice-status
USER 996:988
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
CMD ["python", "-W", "ignore::DeprecationWarning", "bridge.py"]

FROM runtime AS verify
USER root
RUN apt-get update && apt-get install -y --no-install-recommends mumble-server && rm -rf /var/lib/apt/lists/*
COPY test_bridge.py test_mumble_integration.py /app/
USER 996:988
ENV PANTRY_MUMBLE_INTEGRATION=1
CMD ["python", "-W", "ignore::DeprecationWarning", "-m", "unittest", "-v"]
