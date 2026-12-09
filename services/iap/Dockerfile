# syntax=docker/dockerfile:1
FROM golang:1.24-alpine AS builder
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
RUN CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags="-s -w" -o /out/easier-iap ./cmd/easier-iap

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=builder /out/easier-iap /easier-iap
EXPOSE 8080
ENTRYPOINT ["/easier-iap"]
