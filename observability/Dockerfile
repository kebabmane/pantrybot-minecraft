FROM python@sha256:e32be0e55814a08977501ca863271d9bd02443710db8f2afaf8372e2c4508530
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY --chown=996:988 server.py companion.py pricing.py /app/
COPY --chown=996:988 web/ /app/web/
RUN mkdir /projection /voice-status && chown 996:988 /projection /voice-status
USER 996:988
EXPOSE 8080
CMD ["python", "/app/server.py"]
