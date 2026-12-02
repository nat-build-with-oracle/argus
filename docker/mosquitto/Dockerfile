FROM eclipse-mosquitto:2
COPY mosquitto.conf /etc/argus-mosquitto.conf
COPY entrypoint.sh /entrypoint.sh
ENTRYPOINT ["/bin/sh", "/entrypoint.sh"]
