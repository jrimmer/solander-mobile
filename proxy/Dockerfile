# syntax=docker/dockerfile:1
# WS-Gateway push proxy — multi-stage build.
# Builder stage compiles the Go binary; runtime stage runs it from scratch
# (distroless-style). The proxy is stateless in v1 (in-memory store), so no
# volume is required; registrations are re-created by the app on launch.
FROM golang:1.26 AS builder
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd/ ./cmd/
COPY internal/ ./internal/
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/proxy ./cmd/proxy

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=builder /out/proxy /proxy
EXPOSE 8080
ENTRYPOINT ["/proxy"]