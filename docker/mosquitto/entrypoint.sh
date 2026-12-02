#!/bin/sh
# Build the password file from MQTT_USER / MQTT_PASSWORD on every start.
set -e
: "${MQTT_USER:?MQTT_USER is required}"
: "${MQTT_PASSWORD:?MQTT_PASSWORD is required}"
mkdir -p /mosquitto/config
cp /etc/argus-mosquitto.conf /mosquitto/config/mosquitto.conf
rm -f /mosquitto/config/passwd
touch /mosquitto/config/passwd
chmod 0700 /mosquitto/config/passwd
mosquitto_passwd -b /mosquitto/config/passwd "$MQTT_USER" "$MQTT_PASSWORD"
chown mosquitto:mosquitto /mosquitto/config/passwd /mosquitto/data 2>/dev/null || true
exec mosquitto -c /mosquitto/config/mosquitto.conf
