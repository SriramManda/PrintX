FROM python:3.11-slim
WORKDIR /app
COPY server.py .
ENV PORT=8100
ENV PRINTX_RELAY_DATA=/data
EXPOSE 8100
CMD ["python3", "server.py"]
